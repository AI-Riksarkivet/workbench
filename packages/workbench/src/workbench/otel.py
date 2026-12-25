"""OpenTelemetry wiring: opt-in OTLP/HTTP export of every service's traces, metrics and logs.

`make_service_app` calls :func:`setup_otel` for every app it builds, so each service exports as itself (its own
``service.name``) once ``WORKBENCH_OTEL_ENABLED`` is on, and nothing at all while it is off. The OTLP exporters read
``OTEL_EXPORTER_OTLP_*`` from the environment (endpoint, protocol, headers), so this module hardcodes no target. Where
the gateway asks who is sending, each export presents the token in ``WORKBENCH_OTEL_TOKEN_FILE`` as its bearer, read
when the export is sent: no telemetry credential is configured anywhere.

Where telemetry goes is one object, :class:`TelemetrySinks`: the OTLP exporters in a deployment, the SDK's in-memory
ones in a test. What :func:`setup_otel` installs it also removes (:meth:`Telemetry.close`, from the app's lifespan
teardown), since the SDK's providers, the library instrumentations and the root logger's handler are process-wide.
"""

from __future__ import annotations

import logging
import os
import threading
import time
import traceback
from collections.abc import Iterable, Mapping
from contextlib import suppress
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, override

import requests
from fastapi import FastAPI
from opentelemetry.context import Context
from opentelemetry.sdk._logs import LoggerProvider, LogRecordProcessor
from opentelemetry.sdk._logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import MetricReader, PeriodicExportingMetricReader
from opentelemetry.sdk.trace import ReadableSpan, SpanProcessor, TracerProvider
from opentelemetry.sdk.trace import Span as SdkSpan
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace import Status
from pydantic import BaseModel, ConfigDict
from requests.auth import AuthBase
from starlette.types import ASGIApp, Receive, Scope, Send

from workbench import signals
from workbench.config import Settings
from workbench.governed.audit import AUDIT_LOGGER


if TYPE_CHECKING:
    from opentelemetry.instrumentation.instrumentor import BaseInstrumentor
    from opentelemetry.trace import Span


log = logging.getLogger(__name__)

#: The HTTP instrumentations follow the stable HTTP conventions: durations in seconds under
#: `http.server.request.duration` and `http.client.request.duration`, labelled by route, method and status and never by
#: the address a request came to (each pod's own under a kubelet's or a Service's call: the older convention's
#: `http.server_name`). Set here and not by a deployment, since the views below, the alert rules and the dashboard name
#: these metrics; the instrumentation reads it once in a process, at the first library it instruments.
os.environ["OTEL_SEMCONV_STABILITY_OPT_IN"] = "http"

#: Headers the request hook may copy onto a span, and nothing else.
#:
#: An ALLOWLIST rather than a denylist, because the reference's rule is absolute — "Don't put PII
#: (email, raw user id, auth tokens) in span attributes — those go to the trace backend forever" — and
#: a denylist is the wrong shape for a rule you cannot walk back. A header added upstream tomorrow is
#: excluded by default instead of leaking until someone notices.
_SPAN_HEADERS: dict[str, str] = {
    "x-request-id": "request.id",
}


def server_request_hook(span: Span | None, scope: Mapping[str, Any]) -> None:
    """Join the service's own `X-Request-ID` to the span it belongs to.

    `RequestIDMiddleware` mints the id, stores it on `request.state`, echoes it to the caller and
    publishes it to the context var `setup_logging`'s filter reads — so the id a caller quotes from a
    failed request finds the log lines. This is the other half: the same id on the span, so the log
    line and the trace are one search.

    IN THE INSTRUMENTATION, not in another middleware. A hook buffers nothing, which is what makes it
    safe on a streamed body such as a 206 Range response — a `BaseHTTPMiddleware` layer
    fully buffers the response body, so a streaming route cannot carry one.

    Every app `make_service_app` builds carries it, since `setup_otel` passes it to `FastAPIInstrumentor.instrument_app`.

    THE PATH NEVER REACHES THE SPAN, only the route's template: a path can carry a credential (a signed media URL's
    token, `/api/signed-media/{token}`) and a query a person's search. The instrumentation records the path and query in
    its URL attributes before routing, so the hook empties each of them; the template the request matched is the span's
    name and its `http.route`, which the instrumentation sets itself.

    Defensive on both counts the reference's own example is: a missing header is normal (the hook runs
    on every request in every app), and a non-recording span must cost nothing.
    """
    if not (span and span.is_recording()):
        return
    present: Mapping[str, object] = getattr(span, "attributes", None) or {}
    for key in _URL_ATTRIBUTES:
        if key in present:
            span.set_attribute(key, "")
    headers: Iterable[tuple[bytes, bytes]] = scope.get("headers") or []
    for raw_key, raw_value in headers:
        attribute = _SPAN_HEADERS.get(raw_key.decode("latin-1").lower())
        if attribute and raw_value:
            span.set_attribute(attribute, raw_value.decode("latin-1"))


#: The span attributes an HTTP instrumentation fills from a URL, in either semantic convention.
_URL_ATTRIBUTES: Final = ("http.target", "http.url", "url.path", "url.query", "url.full")


class _NoText(SpanProcessor):
    """Hands an app's spans on to its sink without what the instrumentation libraries write in them of a request's own
    text, whichever library.

    The URL a client library puts on its span as it starts: a path names an object of a store, a login's role or a
    table, and a query what was asked. The address called stands beside it (`server.address`, `server.port`). And what
    an exception says, which the SDK records on the span it left as an event with its message and traceback and as the
    status's description: Lance's name a store's location, a refused call's the URL. The error's class stands
    (`error.type`), and the pod's log line written where it was handled carries the rest under the same trace.
    """

    def __init__(self, sink: SpanProcessor) -> None:
        self._sink = sink

    @override
    def on_start(self, span: SdkSpan, parent_context: Context | None = None) -> None:
        present = span.attributes or {}
        for key in _URL_ATTRIBUTES:
            if present.get(key):
                span.set_attribute(key, "")
        self._sink.on_start(span, parent_context)

    @override
    def on_end(self, span: ReadableSpan) -> None:
        if span.events or span.status.description:
            span = ReadableSpan(
                name=span.name,
                context=span.context,
                parent=span.parent,
                resource=span.resource,
                attributes=span.attributes,
                links=span.links,
                kind=span.kind,
                status=Status(span.status.status_code),
                start_time=span.start_time,
                end_time=span.end_time,
                instrumentation_scope=span.instrumentation_scope,
            )
        self._sink.on_end(span)

    @override
    def shutdown(self) -> None:
        self._sink.shutdown()

    @override
    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return self._sink.force_flush(timeout_millis)


#: The doors a kubelet and the app's status badge ask every few seconds, by their exact paths: none is traced or
#: measured, nor is any call made to answer one, which would be a span with no parent.
UNTRACED_DOORS: Final = frozenset({"/livez", "/readyz", "/api/health"})


class _SilentDoors:
    """Answers :data:`UNTRACED_DOORS` with the instrumentation libraries silent (`workbench.signals.silent`)."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["path"] in UNTRACED_DOORS:
            with signals.silent():
                await self.app(scope, receive, send)
            return
        await self.app(scope, receive, send)


#: Explicit bucket boundaries (seconds) for the HTTP server's duration histogram.
#:
#: The convention's own boundaries stop at 10 s, and `histogram_quantile` answers at most the highest FINITE bucket's
#: upper bound, so a latency alert above 10 s could never fire on a request that takes longer. These keep its
#: resolution under 100 ms, which the fast doors are judged by, and extend the tail to 300 s for the slow ones (a derived
#: view's build, a publish's step). The client libraries' own instruments keep the convention's: each library makes one
#: of the same name, and the SDK reports two of them under views as conflicting identities.
HTTP_DURATION_BUCKETS_S: Final[tuple[float, ...]] = (
    0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
    15, 30, 60, 120, 300,
)  # fmt: skip


class _ProjectedToken(AuthBase):
    """The bearer an export presents: the token in the mounted file, read when the export is sent, so a token the kubelet
    replaced is the one presented. An export whose token cannot be read raises (`OSError`, or `ValueError` for an empty
    file) and is not sent: an anonymous export would only be refused."""

    def __init__(self, path: Path) -> None:
        self._path = path

    @override
    def __call__(self, r: requests.PreparedRequest) -> requests.PreparedRequest:
        token = self._path.read_text().strip()
        if not token:
            raise ValueError(f"the OTLP token file {self._path} is empty")
        r.headers["Authorization"] = f"Bearer {token}"
        return r


class TelemetrySinks(BaseModel):
    """Where one app's telemetry goes: a span processor, a metric reader and a log record processor."""

    model_config = ConfigDict(arbitrary_types_allowed=True, frozen=True)

    spans: SpanProcessor
    metrics: MetricReader
    logs: LogRecordProcessor

    @classmethod
    def otlp(cls, token_file: Path | None) -> TelemetrySinks:
        """The OTLP/HTTP exporters the environment configures, batched, each presenting ``token_file``'s token when one is
        named."""
        from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
        from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

        def session() -> requests.Session | None:
            if token_file is None:
                return None
            sender = requests.Session()
            sender.auth = _ProjectedToken(token_file)
            return sender

        return cls(
            spans=BatchSpanProcessor(OTLPSpanExporter(session=session())),
            metrics=PeriodicExportingMetricReader(OTLPMetricExporter(session=session())),
            logs=BatchLogRecordProcessor(OTLPLogExporter(session=session())),
        )


#: How often the SDK's export path may report a failed export: one line per this, however many exports a refusing or
#: unreachable gateway fails (each signal's exporter reports every failed export, a line a second or more).
EXPORT_FAILURE_REPORT_S: Final = 60.0
#: The loggers the SDK reports a failed export on: each signal's OTLP/HTTP exporter and each batching processor
#: (opentelemetry-sdk and -exporter-otlp-proto-http 1.44.0).
_EXPORT_LOGGERS: Final = (
    "opentelemetry.exporter.otlp.proto.http.trace_exporter",
    "opentelemetry.exporter.otlp.proto.http.metric_exporter",
    "opentelemetry.exporter.otlp.proto.http._log_exporter",
    "opentelemetry.sdk._shared_internal",
    "opentelemetry.sdk.trace.export",
    "opentelemetry.sdk.metrics._internal.export",
    "opentelemetry.sdk._logs._internal",
    "opentelemetry.sdk._logs._internal.export",
)


class _NotTheSdksOwn(logging.Filter):
    """Keeps the SDK's and the exporters' own records out of the OTLP log handler: a failed export's report, sent through
    the exporter that failed, fails again and is reported again, for as long as the gateway refuses."""

    @override
    def filter(self, record: logging.LogRecord) -> bool:
        return not record.name.startswith("opentelemetry")


#: The packages whose log messages are fixed sentences, their values apart in the record's arguments (ruff's
#: `G` rules refuse one formatted at the call).
_OWN_LOGGERS: Final = frozenset({"workbench", "viewer", "search", "annotator", "derive"})
#: The fields of a record that are exported: each a number, a route's template or a word of a closed set. Every other
#: one stands in the pod's log alone, so a field added tomorrow is kept back until somebody names it here.
_EXPORTED_FIELDS: Final = frozenset({"method", "route", "status", "code", "complete", "duration_ms", "waited_s", "waited_seconds", "ended", "error_class"})
#: The methods a request is named by; a caller may send any word as one, which is exported as the HTTP conventions' own
#: word for it.
_METHODS: Final = frozenset({"GET", "HEAD", "POST", "PUT", "DELETE", "CONNECT", "OPTIONS", "TRACE", "PATCH", "QUERY"})
#: What a record that is a library's own finished text says in its place.
_KEPT_BACK: Final = "a library's message, in the pod's log"


def _class_of(error: BaseException) -> str:
    kind = type(error)
    return kind.__qualname__ if kind.__module__ == "builtins" else f"{kind.__module__}.{kind.__qualname__}"


def _where_raised(error: BaseException, seen: set[int]) -> str:
    """The frames of ``error``, of what it was raised from and of the errors it groups, each under its class alone."""
    chain: list[BaseException] = []
    link: BaseException | None = error
    while link is not None and id(link) not in seen:
        seen.add(id(link))
        chain.append(link)
        link = link.__cause__ or (None if link.__suppress_context__ else link.__context__)
    parts: list[str] = []
    for one in reversed(chain):
        parts.append(f"{''.join(traceback.format_tb(one.__traceback__))}{_class_of(one)}\n")
        if isinstance(one, BaseExceptionGroup):
            parts += [_where_raised(member, seen) for member in one.exceptions if id(member) not in seen]
    return "\n".join(parts)


class _WithoutText(logging.Handler):
    """Hands each record on to the OTLP handler without what an error, a person or a store put into it.

    An error's text quotes what it was about: Lance's a table's location, a filter's what a person typed, PostgreSQL's a
    row. What is exported says that it happened and where: the message as the code has it, its values left out
    (``"table %s could not be opened"``), the error's class and frames, and :data:`_EXPORTED_FIELDS`. The pod's own log
    holds the whole record under the same trace id, and reading that is the more trusted right (docs/DEPLOY.md § Logs).
    The audit trail names people on purpose, on a route of its own, and is handed on whole. An error a record carries as
    a value, not as its ``exc_info``, is named by its class too.
    """

    def __init__(self, exporter: logging.Handler) -> None:
        super().__init__()
        self._exporter = exporter

    @override
    def emit(self, record: logging.LogRecord) -> None:
        self._exporter.handle(record if record.name == AUDIT_LOGGER else self._stripped(record))

    @staticmethod
    def _stripped(record: logging.LogRecord) -> logging.LogRecord:
        fields = {name: value for name, value in vars(record).items() if name in _EXPORTED_FIELDS}
        if "method" in fields and fields["method"] not in _METHODS:
            fields["method"] = "_OTHER"
        fixed = isinstance(record.msg, str) and (bool(record.args) or record.name.partition(".")[0] in _OWN_LOGGERS)
        error = record.exc_info[1] if record.exc_info else None
        if error is None:
            values = record.args.values() if isinstance(record.args, Mapping) else record.args or ()
            error = next((value for value in (*values, *vars(record).values()) if isinstance(value, BaseException)), None)
        if error is not None:
            fields |= {"exception.type": _class_of(error), "exception.stacktrace": _where_raised(error, set())}
        kept = {name: getattr(record, name) for name in ("name", "levelno", "levelname", "created")}
        return logging.makeLogRecord({**kept, "msg": record.msg if fixed else _KEPT_BACK, **fields})


class _OncePerInterval(logging.Filter):
    """Lets one warning or worse through per ``seconds``, across every logger it is on; lesser records pass."""

    def __init__(self, seconds: float) -> None:
        super().__init__()
        self._seconds = seconds
        self._next = 0.0
        self._lock = threading.Lock()

    @override
    def filter(self, record: logging.LogRecord) -> bool:
        if record.levelno < logging.WARNING:
            return True
        with self._lock:
            now = time.monotonic()
            if now < self._next:
                return False
            self._next = now + self._seconds
            return True


class Telemetry(BaseModel):
    """What :func:`setup_otel` installed for one app, so :meth:`close` can take it all down again."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    tracer_provider: TracerProvider
    meter_provider: MeterProvider
    logger_provider: LoggerProvider
    handler: logging.Handler
    reports: logging.Filter
    instrumented: list[Any]
    own: signals.Installed

    def close(self) -> None:
        """Remove the root logger's handler, undo the library instrumentations this app made, and shut the providers
        down, which sends what they still hold. Suppressed per step: a teardown that raises hides what comes after it."""
        signals.uninstall(self.own)
        logging.getLogger().removeHandler(self.handler)
        for instrumentor in reversed(self.instrumented):
            with suppress(Exception):
                instrumentor.uninstrument()
        for provider in (self.tracer_provider, self.meter_provider, self.logger_provider):
            with suppress(Exception):
                provider.shutdown()
        # After the providers' last export, which a refusing gateway fails too.
        for name in _EXPORT_LOGGERS:
            logging.getLogger(name).removeFilter(self.reports)

    def close_within(self, seconds: float) -> bool:
        """:meth:`close`, waited for ``seconds`` at most: whether it finished. Sending what the providers hold waits on the
        gateway (10 s per signal by the SDK's default), and a process stopping must not; past ``seconds`` the rest is
        abandoned to the process's exit."""
        closing = threading.Thread(target=self.close, name="telemetry-close", daemon=True)
        closing.start()
        closing.join(seconds)
        return not closing.is_alive()


def _instrument(instrumentor: BaseInstrumentor, done: list[Any], **kwargs: object) -> None:
    """Instrument a process-wide library once, recording it so the app that did can undo it."""
    if instrumentor.is_instrumented_by_opentelemetry:
        return
    # An instrumentor whose library is absent or of another version declines (it logs why) and stays uninstrumented.
    instrumentor.instrument(**kwargs)
    if instrumentor.is_instrumented_by_opentelemetry:
        done.append(instrumentor)


def setup_otel(app: FastAPI, service_name: str, settings: Settings, sinks: TelemetrySinks | None = None) -> Telemetry | None:
    """Export ``app``'s traces, metrics and logs as ``service_name`` when ``settings.otel_enabled``; ``None`` when off.

    **`Settings` DECIDES, and the endpoint env never does.** `dagger call test` injects `OTEL_EXPORTER_OTLP_ENDPOINT` into
    every container for Dagger's own telemetry, and its collector rejects application metrics, so an ambient endpoint
    deciding would have every app a test builds retry against it with backoff. Off is off.

    ``sinks`` defaults to the OTLP exporters (:meth:`TelemetrySinks.otlp`). The providers are this app's own and are
    passed to every instrumentation, and the logs reach the provider through a handler of this app's own on the root
    logger: neither depends on the process-wide providers, which the SDK sets only once. Those are set too, for code that
    asks the API for a tracer or a meter. The ``workbench.audit`` records reach the logs pipeline on their own instrumentation
    scope, the logger's name (`workbench.governed.audit`).
    """
    if not settings.otel_enabled:
        return None

    from opentelemetry import metrics, trace
    from opentelemetry._logs import set_logger_provider
    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
    from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
    from opentelemetry.instrumentation.logging import LoggingInstrumentor
    from opentelemetry.instrumentation.logging.handler import LoggingHandler
    from opentelemetry.sdk.metrics import Histogram
    from opentelemetry.sdk.metrics.view import ExplicitBucketHistogramAggregation, View
    from opentelemetry.sdk.resources import Resource

    sinks = sinks if sinks is not None else TelemetrySinks.otlp(settings.otel_token_file)
    # The explicit `service.name` wins over `OTEL_SERVICE_NAME`; `OTEL_RESOURCE_ATTRIBUTES` adds the rest.
    resource = Resource.create({"service.name": service_name})

    # `shutdown_on_exit=False` on all three: the app's lifespan shuts them down within its bound
    # (`Telemetry.close_within`), and a shutdown the SDK registered at exit would wait on the gateway again, unbounded.
    tracer_provider = TracerProvider(resource=resource, shutdown_on_exit=False)
    tracer_provider.add_span_processor(_NoText(sinks.spans))
    # THE VIEW IS WHAT MAKES A SLOW-REQUEST ALERT REACHABLE. By the instrument's name rather than by a wildcard, so a
    # future instrument does not silently inherit a tail sized for a sweep.
    views = [
        View(
            instrument_type=Histogram,
            instrument_name="http.server.request.duration",
            aggregation=ExplicitBucketHistogramAggregation(HTTP_DURATION_BUCKETS_S),
        )
    ]
    meter_provider = MeterProvider(resource=resource, metric_readers=[sinks.metrics], views=views, shutdown_on_exit=False)
    logger_provider = LoggerProvider(resource=resource, shutdown_on_exit=False)
    logger_provider.add_log_record_processor(sinks.logs)
    trace.set_tracer_provider(tracer_provider)
    metrics.set_meter_provider(meter_provider)
    set_logger_provider(logger_provider)

    # The logs reach THIS provider: the instrumentation's own handler would bind to the process-wide one, which the SDK
    # sets once per process.
    handler = _WithoutText(LoggingHandler(logger_provider=logger_provider))
    handler.addFilter(_NotTheSdksOwn())
    logging.getLogger().addHandler(handler)
    # A refused or unreachable gateway: one line per `EXPORT_FAILURE_REPORT_S`, not one per failed export.
    reports = _OncePerInterval(EXPORT_FAILURE_REPORT_S)
    for name in _EXPORT_LOGGERS:
        logging.getLogger(name).addFilter(reports)

    app.add_middleware(_SilentDoors)
    # One span per request: the instrumentation would otherwise add a span for every ASGI `receive` and `send`, and a
    # streamed 206 a video is sought through is sent in as many chunks as it holds.
    FastAPIInstrumentor.instrument_app(
        app,
        tracer_provider=tracer_provider,
        meter_provider=meter_provider,
        server_request_hook=server_request_hook,
        exclude_spans=["receive", "send"],
        excluded_urls=",".join(f"^[a-z]+://[^/]+{door}$" for door in sorted(UNTRACED_DOORS)),
    )
    done: list[Any] = []
    # `inject_trace_context`, never `set_logging_format`: the latter calls `logging.basicConfig`, which does nothing beside
    # `setup_logging`'s handler; `setup_logging`'s own format prints the ids this attaches to every record.
    _instrument(LoggingInstrumentor(), done, tracer_provider=tracer_provider, inject_trace_context=True, enable_log_auto_instrumentation=False)
    _instrument(HTTPXClientInstrumentor(), done, tracer_provider=tracer_provider, meter_provider=meter_provider)
    # `requests`, aiohttp (the OpenFGA client's transport), botocore and urllib3 (the lance-namespace REST client's): an
    # uninstrumented expensive leg beside instrumented cheap ones makes a trace misleading, not just incomplete. Each is
    # guarded: a deployable without the library gets no client spans for it, never a service that cannot start.
    with suppress(ImportError):
        from opentelemetry.instrumentation.requests import RequestsInstrumentor

        _instrument(RequestsInstrumentor(), done, tracer_provider=tracer_provider, meter_provider=meter_provider)
    with suppress(ImportError):
        from opentelemetry.instrumentation.aiohttp_client import AioHttpClientInstrumentor

        _instrument(AioHttpClientInstrumentor(), done, tracer_provider=tracer_provider, meter_provider=meter_provider)
    with suppress(ImportError):
        from opentelemetry.instrumentation.botocore import BotocoreInstrumentor

        _instrument(BotocoreInstrumentor(), done, tracer_provider=tracer_provider)
    with suppress(ImportError):
        from opentelemetry.instrumentation.urllib3 import URLLib3Instrumentor

        _instrument(URLLib3Instrumentor(), done, tracer_provider=tracer_provider, meter_provider=meter_provider)
    own = signals.Installed(tracer_provider.get_tracer(signals.SCOPE), meter_provider.get_meter(signals.SCOPE), meter_provider)
    signals.install(own)
    return Telemetry(
        tracer_provider=tracer_provider,
        meter_provider=meter_provider,
        logger_provider=logger_provider,
        handler=handler,
        reports=reports,
        instrumented=done,
        own=own,
    )
