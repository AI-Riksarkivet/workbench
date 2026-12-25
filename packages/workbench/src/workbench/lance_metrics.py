"""Lance's own metrics (object store requests, scans, caches), reported on the meter provider of each app that exports
telemetry.

`lance.otel.instrument_lance_metrics` makes its instruments once in a process, on the first provider it is given, and
answers every later call by doing nothing (pylance 15.0.0, measured 2026-12-25: a second provider reported none). A pod
builds one app; a process that builds several (the suite) would report on the first alone, which its test has closed. So
the bridge is given a meter that keeps what it is asked to make, and each app's provider makes those instruments anew.

MEASURED on pylance 15.0.0 (2026-12-25), on a disk and on an S3 store: the labels are the operation, the store's scheme
(``base``: ``file``, ``s3``), the cache, its backend, the type cached, the outcome and a bucket's ``le``. None names a
bucket, a path or a table.
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Sequence
from typing import Any, Final, cast

import opentelemetry.metrics as otel_metrics
from lance.otel import instrument_lance_metrics

from workbench import signals


class _Kept:
    """A meter provider and its meter, as far as the bridge uses them: keeps each instrument asked of it."""

    def __init__(self) -> None:
        self.made: list[Callable[[otel_metrics.Meter], object]] = []

    def get_meter(self, name: str) -> _Kept:
        del name
        return self

    def create_observable_counter(self, name: str, callbacks: Sequence[Any], unit: str = "", description: str = "") -> None:
        self.made.append(lambda meter: meter.create_observable_counter(name, callbacks, unit, description))

    def create_observable_gauge(self, name: str, callbacks: Sequence[Any], unit: str = "", description: str = "") -> None:
        self.made.append(lambda meter: meter.create_observable_gauge(name, callbacks, unit, description))


_kept: Final = _Kept()
_lock: Final = threading.Lock()


def report_lance_metrics(installed: signals.Installed) -> None:
    """Report Lance's metrics beside ``installed``'s own until it is shut down."""
    with _lock:
        if not _kept.made:
            instrument_lance_metrics(cast("otel_metrics.MeterProvider", _kept))
    meter = installed.meters.get_meter("lance")
    for make in _kept.made:
        make(meter)


# A process that opens a table reports them; `derive`, which holds no Lance, never loads this module.
signals.on_install(report_lance_metrics)

__all__ = ["report_lance_metrics"]
