"""The spans and metrics the workbench makes by its own hand, beside those the instrumentation libraries make.

An app that exports telemetry installs where they go (`workbench.otel.setup_otel`, :func:`install`) and takes it back
when it stops. With nothing installed every function here does nothing, so the code that calls them asks no setting.
Nothing here raises into its caller: telemetry never fails a request.

A CLIENT span needs a parent. A call to another system is a span only inside a request or a run that is traced
(:func:`call`, :func:`step`); one made by a background poll would be a trace of its own holding one call, which explains
no request, and polls outnumber requests. So a poll runs under :func:`polled`, which silences the instrumentation
libraries too and counts how it ended; background work that does something is a trace of its own (:func:`work`), and its
calls hang under it.

Every label of a metric is a member of a closed set, declared with the metric (:class:`Counted`), and each of its series
is reported from 0, so the first event of one is an increase and not a new series (`chart/files/alerts/rules.yml`).

What a span or a label may say: which operation, which table and version, how many rows and bytes, which bound, which
class of error. Never a secret, a person, a value, a statement's or a filter's text, a key, a path or a location.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable, Generator, Mapping, Sequence
from contextlib import AbstractContextManager, contextmanager
from enum import StrEnum
from itertools import product
from typing import Final

from opentelemetry import context as otel_context
from opentelemetry import metrics, trace
from opentelemetry.instrumentation.utils import is_instrumentation_enabled, suppress_instrumentation
from opentelemetry.trace import INVALID_SPAN, Span, SpanKind, Status, StatusCode
from opentelemetry.util.types import AttributeValue


log = logging.getLogger(__name__)

#: The instrumentation scope of every span and metric made here.
SCOPE: Final = "workbench"


class Installed:
    """Where one app's own spans and metrics go, and the instruments made on it so far."""

    def __init__(self, tracer: trace.Tracer, meter: metrics.Meter, meters: metrics.MeterProvider) -> None:
        self.tracer = tracer
        self.meter = meter
        #: What makes a meter of another scope, for a library's own metrics (`workbench.lance_metrics`).
        self.meters = meters
        self._counters: dict[str, metrics.Counter] = {}
        self._histograms: dict[str, metrics.Histogram] = {}
        self._lock = threading.Lock()

    def counter(self, name: str, unit: str, description: str) -> metrics.Counter:
        with self._lock:
            if name not in self._counters:
                self._counters[name] = self.meter.create_counter(name, unit=unit, description=description)
            return self._counters[name]

    def histogram(self, name: str, unit: str, description: str, buckets: Sequence[float]) -> metrics.Histogram:
        with self._lock:
            if name not in self._histograms:
                self._histograms[name] = self.meter.create_histogram(name, unit=unit, description=description, explicit_bucket_boundaries_advisory=buckets)
            return self._histograms[name]


#: The apps of this process that export telemetry, the last installed the one used: one in a pod, more only in a test.
_installed: list[Installed] = []
#: What each app's telemetry starts with (:func:`on_install`).
_starts: list[Callable[[Installed], None]] = []


def install(installed: Installed) -> None:
    """Send the spans and metrics made here to ``installed``, each declared counter's series starting at 0."""
    _installed.append(installed)
    for start in _starts:
        _quietly(start, installed)


def uninstall(installed: Installed) -> None:
    if installed in _installed:
        _installed.remove(installed)


def on_install(start: Callable[[Installed], None]) -> None:
    """Run ``start`` on each app's telemetry as it is installed, and on the one installed now."""
    _starts.append(start)
    if _installed:
        _quietly(start, _installed[-1])


def _quietly(run: Callable[[Installed], None], installed: Installed) -> None:
    try:
        run(installed)
    except Exception:
        log.warning("telemetry_not_recorded", exc_info=True)


def record(write: Callable[[Installed], None]) -> None:
    """Have ``write`` record on the telemetry installed now, where there is any."""
    if _installed:
        _quietly(write, _installed[-1])


class Counted:
    """A counter whose labels are each a member of a closed set, every combination reported from 0."""

    def __init__(self, name: str, *, unit: str, description: str, labels: Mapping[str, type[StrEnum]]) -> None:
        self.name, self._unit, self._description, self._labels = name, unit, description, labels
        on_install(self._start)

    def _start(self, installed: Installed) -> None:
        counter = installed.counter(self.name, self._unit, self._description)
        for values in product(*self._labels.values()):
            counter.add(0, {label: str(value) for label, value in zip(self._labels, values, strict=True)})

    def add(self, **labels: StrEnum) -> None:
        """Count one event.

        Raises:
            TypeError: the labels are not the ones declared, each of its own set.
        """
        if labels.keys() != self._labels.keys() or not all(isinstance(value, self._labels[label]) for label, value in labels.items()):
            raise TypeError(f"{self.name} is counted by {sorted(self._labels)}, each a member of its own set")
        said = {label: str(value) for label, value in labels.items()}
        record(lambda installed: installed.counter(self.name, self._unit, self._description).add(1, said))


class Bound(StrEnum):
    """Which bound a request was refused for, because of load: every one a service holds itself to."""

    DERIVED_BUILDS = "derived_builds"
    DERIVE_READS = "derive_reads"
    SORT_OR_FILTER = "sort_or_filter"
    SEARCHES = "searches"
    PICTURE_SEARCHES = "picture_searches"
    SEARCH_RATE = "search_rate"
    LIVE_STREAMS = "live_streams"
    LIVE_STREAMS_PER_PERSON = "live_streams_per_person"
    EXPORT_RUNS = "export_runs"
    DATABASE_POOL = "database_pool"
    DATABASE_STATEMENT = "database_statement"


REFUSALS: Final = Counted(
    "workbench.refusals", unit="{refusal}", description="Requests refused because of load, by the bound they met.", labels={"bound": Bound}
)


class Poll(StrEnum):
    """What a service asks of another it cannot do without: on its own, for no request, and of the authorization store in
    a request too."""

    ISSUER_KEYS = "issuer_keys"
    MODEL_SERVER = "model_server"
    DATABASE_LOGIN = "database_login"
    AUTHORIZATION_STORE = "authorization_store"
    PUBLISH_SWEEP = "publish_sweep"


class Polled(StrEnum):
    ANSWERED = "answered"
    FAILED = "failed"


POLLS: Final = Counted(
    "workbench.polls",
    unit="{poll}",
    description="What the service asked of another it cannot do without, by whether it was answered.",
    labels={"poll": Poll, "outcome": Polled},
)


@contextmanager
def silent() -> Generator[None]:
    """What runs inside makes no span: neither one made here nor an instrumentation library's."""
    if not _installed:
        yield
        return
    with suppress_instrumentation():
        yield


@contextmanager
def polled(poll: Poll) -> Generator[None]:
    """One ask of a background poll: silent, and counted by whether it raised."""
    with silent():
        try:
            yield
        except BaseException:
            POLLS.add(poll=poll, outcome=Polled.FAILED)
            raise
    POLLS.add(poll=poll, outcome=Polled.ANSWERED)


def _tracer(*, parented: bool) -> trace.Tracer | None:
    if not _installed or not is_instrumentation_enabled() or (parented and not trace.get_current_span().is_recording()):
        return None
    return _installed[-1].tracer


def traced() -> bool:
    """Whether a :func:`step` or :func:`call` made now would be recorded, for a caller whose attributes cost something."""
    return _tracer(parented=True) is not None


def failed(span: Span, exc: BaseException) -> None:
    """``span`` ended by ``exc``, named by its class alone: an error's text quotes what was asked."""
    span.set_attribute("error.type", type(exc).__qualname__)
    span.set_status(Status(StatusCode.ERROR))


@contextmanager
def _spanned(tracer: trace.Tracer | None, name: str, kind: SpanKind, attributes: Mapping[str, AttributeValue] | None) -> Generator[Span]:
    if tracer is None:
        yield INVALID_SPAN
        return
    with tracer.start_as_current_span(name, kind=kind, attributes=attributes, record_exception=False, set_status_on_exception=False) as span:
        try:
            yield span
        except BaseException as exc:
            failed(span, exc)
            raise


def step(name: str, attributes: Mapping[str, AttributeValue] | None = None) -> AbstractContextManager[Span]:
    """A step of the request or run being traced, in this process; nothing where none is."""
    return _spanned(_tracer(parented=True), name, SpanKind.INTERNAL, attributes)


def call(name: str, attributes: Mapping[str, AttributeValue] | None = None) -> AbstractContextManager[Span]:
    """A call to another system made in the request or run being traced; nothing where none is."""
    return _spanned(_tracer(parented=True), name, SpanKind.CLIENT, attributes)


def work(name: str, attributes: Mapping[str, AttributeValue] | None = None) -> AbstractContextManager[Span]:
    """Work done in the background: a step of the request that started it, or a trace of its own."""
    return _spanned(_tracer(parented=False), name, SpanKind.INTERNAL, attributes)


def open_step(name: str, attributes: Mapping[str, AttributeValue] | None = None) -> Span:
    """:func:`step` for a read whose rows its caller takes as it goes: the span is current to nobody, and its caller ends
    it."""
    tracer = _tracer(parented=True)
    return INVALID_SPAN if tracer is None else tracer.start_span(name, attributes=attributes)


def past_step(name: str, began: int, attributes: Mapping[str, AttributeValue] | None = None, *, ended_by: BaseException | None = None) -> None:
    """A :func:`step` that ends now and began at ``began`` (`time.time_ns`): for one worth a span only once it is known
    how long it took."""
    if (tracer := _tracer(parented=True)) is None:
        return
    span = tracer.start_span(name, attributes=attributes, start_time=began)
    if ended_by is not None:
        failed(span, ended_by)
    span.end()


@contextmanager
def outside_any_trace() -> Generator[None]:
    """What starts inside belongs to no trace: a task that serves whoever comes after the request that started it."""
    token = otel_context.attach(trace.set_span_in_context(INVALID_SPAN))
    try:
        yield
    finally:
        otel_context.detach(token)


__all__ = [
    "POLLS",
    "REFUSALS",
    "SCOPE",
    "Bound",
    "Counted",
    "Installed",
    "Poll",
    "Polled",
    "call",
    "failed",
    "install",
    "on_install",
    "open_step",
    "outside_any_trace",
    "past_step",
    "polled",
    "record",
    "silent",
    "step",
    "traced",
    "uninstall",
    "work",
]
