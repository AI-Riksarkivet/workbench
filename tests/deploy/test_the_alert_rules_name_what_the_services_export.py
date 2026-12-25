"""Every metric and label the chart's alert rules and its dashboard ask for is one a service exports.

A rule over a name nobody exports is silent forever, and promtool cannot tell: its tests make up the series they judge.
So the services run in this process one after another, as apps that each start and end their telemetry, are asked a
little, and what they export is read as a Prometheus-compatible store holds it (the OpenTelemetry project's own
translation, `opentelemetry-exporter-prometheus`).
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from pathlib import Path

import pyarrow as pa
import pytest
import yaml
from opentelemetry.exporter.prometheus import PrometheusMetricReader
from prometheus_client import REGISTRY

from annotator.core.config import get_annotator_settings
from tests.media_catalog import write_table
from tests.media_services import SERVICES, running
from tests.postgres import StateDatabase
from tests.telemetry_sinks import MemorySinks
from workbench.otel import TelemetrySinks


FILES = Path(__file__).resolve().parents[2] / "chart" / "files"
#: What a store adds to every series from the resource that sent it, and what PromQL names of its own.
ADDED = {"service_name", "le"}
_METRIC = re.compile(r"\b(?:workbench|http_server|db_client|lance)_[a-z_]+(?=[{\[])")
_LABELS = re.compile(r"(\w+)(?:=~|!~|!=|=)\"")
_BY = re.compile(r"by \(([^)]*)\)")


def _asked_for() -> Iterator[tuple[str, set[str], set[str]]]:
    """Each expression of the rules and the dashboard: which it is, the metrics it reads and the labels it names."""
    rules = yaml.safe_load((FILES / "alerts" / "rules.yml").read_text())
    dashboard = json.loads((FILES / "dashboards" / "workbench.json").read_text())
    expressions = [(rule["alert"], rule["expr"]) for group in rules["groups"] for rule in group["rules"]]
    for name, panel in dashboard["spec"]["panels"].items():
        expressions += [(name, query["spec"]["plugin"]["spec"]["query"]) for query in panel["spec"]["queries"]]
    for name, expression in expressions:
        grouped = {label.strip() for by in _BY.findall(expression) for label in by.split(",")}
        yield name, set(_METRIC.findall(expression)), {*_LABELS.findall(expression), *grouped} - ADDED


def test_every_metric_and_label_a_rule_or_the_dashboard_reads_is_exported(
    state_database: StateDatabase, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_table(tmp_path, ["survey", "pages"], pa.table({"doc_id": ["a", "b"], "size": [1, 2]}))
    env = {
        "WORKBENCH_SOURCES": [{"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(tmp_path)}}],
        "WORKBENCH_OTEL_ENABLED": True,
    }
    for name, value in state_database.env().items():
        monkeypatch.setenv(name, value)
    get_annotator_settings.cache_clear()
    doors = {"viewer": "/api/datasets/archive~survey/tables/pages/rows", "search": "/api/search?dataset=archive~survey&q=x", "annotator": "/projects"}
    exported: dict[str, set[str]] = {}
    of_lance: dict[str, bool] = {}
    for service in SERVICES:
        sinks, reader = MemorySinks().sinks, PrometheusMetricReader()
        with running(service, env, monkeypatch, telemetry=TelemetrySinks(spans=sinks.spans, metrics=reader, logs=sinks.logs)) as client:
            client.get(doors[service])
            samples = [sample for family in REGISTRY.collect() for sample in family.samples]
        for sample in samples:
            exported.setdefault(sample.name, set()).update(sample.labels)
        of_lance[service] = any(sample.name.startswith("lance_") for sample in samples)
    get_annotator_settings.cache_clear()

    asked = list(_asked_for())
    assert len(asked) >= 15
    unknown = [
        (name, sorted(metrics - exported.keys()), sorted(labels - {label for metric in metrics for label in exported.get(metric, ())}))
        for name, metrics, labels in asked
    ]
    assert [missing for missing in unknown if missing[1:] != ([], [])] == []
    assert all(metrics for _name, metrics, _labels in asked)
    # Lance reports to one provider a process: each app after the first is given what the first was.
    assert of_lance["viewer"] and of_lance["search"], of_lance
