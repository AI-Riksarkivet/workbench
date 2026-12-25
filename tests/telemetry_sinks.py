"""The SDK's in-memory telemetry sinks, for a test that reads what an app exported.

Apart from `tests.media_services`, so a suite of the kit's own can use them without importing the services.
"""

from __future__ import annotations

from collections.abc import Generator, Mapping
from contextlib import contextmanager
from typing import Any

from opentelemetry.sdk._logs import ReadableLogRecord
from opentelemetry.sdk._logs.export import InMemoryLogRecordExporter, SimpleLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader, MetricsData
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from workbench import signals
from workbench.otel import TelemetrySinks


class MemorySinks:
    """The SDK's in-memory exporters, synchronous, so what a request emitted is there when it returns."""

    def __init__(self) -> None:
        self.spans = InMemorySpanExporter()
        self.logs = InMemoryLogRecordExporter()
        self.metrics = InMemoryMetricReader()
        self.sinks = TelemetrySinks(spans=SimpleSpanProcessor(self.spans), metrics=self.metrics, logs=SimpleLogRecordProcessor(self.logs))

    def finished_spans(self) -> tuple[ReadableSpan, ...]:
        return self.spans.get_finished_spans()

    def finished_logs(self) -> tuple[ReadableLogRecord, ...]:
        return self.logs.get_finished_logs()

    def metrics_data(self) -> MetricsData | None:
        return self.metrics.get_metrics_data()

    def points(self, metric: str) -> list[tuple[Mapping[str, Any], Any]]:
        """Each series of ``metric`` as it stands: its labels, and its value (a histogram's count)."""
        data = self.metrics_data()
        return [
            (dict(point.attributes or {}), getattr(point, "value", None) if hasattr(point, "value") else point.count)
            for resource in (data.resource_metrics if data else [])
            for scoped in resource.scope_metrics
            for found in scoped.metrics
            if found.name == metric
            for point in found.data.data_points
        ]

    @contextmanager
    def of_this_process(self) -> Generator[None]:
        """What the code under test makes by its own hand (`workbench.signals`) goes here, with no app to install it."""
        tracers, meters = TracerProvider(), MeterProvider([self.metrics])
        tracers.add_span_processor(SimpleSpanProcessor(self.spans))
        installed = signals.Installed(tracers.get_tracer(signals.SCOPE), meters.get_meter(signals.SCOPE), meters)
        signals.install(installed)
        try:
            yield
        finally:
            signals.uninstall(installed)
