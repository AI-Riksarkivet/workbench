"""The viewer, search, the annotator and `derive` each export their telemetry as themselves, and only when the deployment says so.

Each runs its real app and lifespan with sign-in on, against a loopback issuer and the workbench's own OpenFGA, and is
asked one of its doors with no token, which it refuses (401) and records on the audit trail. With observability on, the
request's server span, its duration metric and the audit record reach the sinks under the service's own `service.name`,
the audit record on its own instrumentation scope (`workbench.audit`), and nothing the request named (its path, its query)
rides a span or a record. An error whose words quote what was asked is exported as its class, its frames and its trace,
and read whole in the pod's own log under that trace. With it off, nothing reaches them, though the environment names an OTLP endpoint.
"""

from __future__ import annotations

import io
import logging
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import derive.main as derive_main
from derive.config import DeriveSettings
from tests.identity import IDP_ID, WORKBENCH_AUDIENCE, Provider
from tests.media_services import SERVICES, running
from tests.openfga import OpenFgaStore
from tests.telemetry_sinks import MemorySinks
from workbench.exceptions import ServiceUnavailableError


#: A door each service refuses a caller without a token at, the marker in what the request names.
MARK = "marked-a91c"
DOORS = {"viewer": f"/api/datasets/archive~{MARK}/descriptor", "search": f"/api/search?q={MARK}&dataset=archive~x", "annotator": f"/me?probe={MARK}"}

#: `derive` signs nobody in: it admits the viewer's pod, or here everyone.
_DERIVE = {"DERIVE_MEDIA_URL": "http://127.0.0.1:9/api/signed-media", "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": True, "WORKBENCH_OTEL_ENABLED": True}


def _env(provider: Provider, store: OpenFgaStore, root: Path, *, observed: bool) -> dict[str, object]:
    return {
        "WORKBENCH_SOURCES": [{"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(root)}}],
        "WORKBENCH_FGA_ENABLED": True,
        "WORKBENCH_FGA_API_URL": store.url,
        "WORKBENCH_FGA_STORE": store.name,
        "WORKBENCH_FGA_MODEL_ID": store.model_id,
        "WORKBENCH_OIDC_ENABLED": True,
        "WORKBENCH_OIDC_ISSUER": provider.issuer,
        "WORKBENCH_OIDC_AUDIENCE": WORKBENCH_AUDIENCE,
        "WORKBENCH_OIDC_IDP_ID": IDP_ID,
        "WORKBENCH_OIDC_ALLOW_INSECURE": True,
        "WORKBENCH_DPOP_REQUIRED": False,
        "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": False,
        "WORKBENCH_OTEL_ENABLED": observed,
    }


@pytest.mark.parametrize("service", SERVICES)
def test_a_refused_request_is_traced_measured_and_audited_as_the_service_that_refused_it(
    service: str, oidc_provider: Provider, openfga_store: OpenFgaStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sinks = MemorySinks()
    with running(service, _env(oidc_provider, openfga_store, tmp_path, observed=True), monkeypatch, telemetry=sinks.sinks) as client:
        refused = client.get(DOORS[service])
        metrics = sinks.metrics_data()

    spans = sinks.finished_spans()
    server = [span for span in spans if span.kind.name == "SERVER"]
    audit = [record for record in sinks.finished_logs() if record.instrumentation_scope is not None and record.instrumentation_scope.name == "workbench.audit"]
    measured = {
        (scope.resource.attributes.get("service.name"), metric.name)
        for scope in (metrics.resource_metrics if metrics else [])
        for scoped in scope.scope_metrics
        for metric in scoped.metrics
    }
    named = [str(value) for span in spans for value in (span.attributes or {}).values()] + [
        str(value) for record in sinks.finished_logs() for value in [record.log_record.body, *(record.log_record.attributes or {}).values()]
    ]
    assert refused.status_code == 401
    assert [(span.resource.attributes.get("service.name"), span.attributes and span.attributes.get("http.response.status_code")) for span in server] == [
        (service, 401)
    ]
    assert [
        (
            record.resource.attributes.get("service.name"),
            (record.log_record.attributes or {}).get("audit.action"),
            (record.log_record.attributes or {}).get("audit.outcome"),
        )
        for record in audit
    ] == [(service, "authn", "failure")]
    assert (service, "http.server.request.duration") in measured, sorted(measured)
    assert [value for value in named if MARK in value] == []


@pytest.mark.parametrize("service", (*SERVICES, "derive"))
def test_an_errors_words_stay_in_the_pods_log_and_its_class_and_place_are_exported_under_the_same_trace(
    service: str, oidc_provider: Provider, openfga_store: OpenFgaStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    said = {"typed": f"hamnen-{MARK}", "document": f"vol-{MARK}", "path": f"s3://lake/{MARK}.lance"}

    def fails() -> None:
        try:
            raise FileNotFoundError(f"Not found: {said['path']}")
        except FileNotFoundError as gone:
            logging.getLogger("workbench.probe").warning("document %s could not be read", said["document"], exc_info=True)
            logging.getLogger("workbench.probe").warning("the read met %s", gone)
            logging.getLogger("workbench.probe").warning("document_left_out", extra={"document": said["document"], "error": gone})
            logging.getLogger("a.library").warning(f"no rows for {said['typed']}")  # noqa: G004 -- a library's finished text
            raise ServiceUnavailableError(f"nothing answers {said['typed']}") from gone

    sinks, stdout = MemorySinks(), io.StringIO()
    if service == "derive":
        serving = TestClient(derive_main.build_app(DeriveSettings.model_validate(_DERIVE), telemetry=sinks.sinks))
    else:
        serving = running(service, _env(oidc_provider, openfga_store, tmp_path, observed=True), monkeypatch, telemetry=sinks.sinks)
    with serving as client:
        pod = next(handler for handler in logging.getLogger().handlers if handler.get_name() == "workbench-stdout")
        assert isinstance(pod, logging.StreamHandler)
        monkeypatch.setattr(pod, "stream", stdout)
        assert isinstance(client.app, FastAPI)
        client.app.add_api_route("/fails", fails)
        client.request(MARK.upper(), "/fails")
        failed = client.get("/fails", headers={"X-Request-ID": MARK})

    records = [(record, dict(record.log_record.attributes or {})) for record in sinks.finished_logs()]
    trace = next(format(span.context.trace_id, "032x") for span in sinks.finished_spans() if span.context and span.name == "GET /fails")
    probed = {str(record.log_record.body): fields for record, fields in records if format(record.log_record.trace_id or 0, "032x") == trace}
    assert failed.status_code == 503
    assert [str(value) for record, fields in records for value in (record.log_record.body, *fields.values()) if MARK in str(value).lower()] == []
    assert {body: fields.get("exception.type") for body, fields in probed.items() if body != "request"} == {
        "document %s could not be read": "FileNotFoundError",
        "the read met %s": "FileNotFoundError",
        "document_left_out": "FileNotFoundError",
        "a library's message, in the pod's log": None,
        "domain error": "workbench.exceptions.ServiceUnavailableError",
    }
    # Both errors of the chain, each with the function that raised it.
    placed = str(probed["domain error"]["exception.stacktrace"])
    assert [placed.count(part) for part in ("in fails", "FileNotFoundError\n", "ServiceUnavailableError\n")] == [2, 1, 1]
    lines = [line for line in stdout.getvalue().splitlines() if trace in line]
    assert [line for line in lines if "document_left_out" in line and said["document"] in line and said["path"] in line] != []
    assert [text for text in said.values() if text not in stdout.getvalue()] == []


@pytest.mark.parametrize("service", SERVICES)
def test_with_observability_off_a_service_exports_nothing(
    service: str, oidc_provider: Provider, openfga_store: OpenFgaStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.invalid:4318")
    sinks = MemorySinks()
    with running(service, _env(oidc_provider, openfga_store, tmp_path, observed=False), monkeypatch, telemetry=sinks.sinks) as client:
        refused = client.get(DOORS[service])

    assert (refused.status_code, sinks.finished_spans(), sinks.finished_logs()) == (401, (), ())
