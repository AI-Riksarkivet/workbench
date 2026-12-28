"""The `lance_atlas` library as the viewer reads with it: a dataset's described space as the library's, every read told to
the request's summary (`workbench.lancekit.read_summary`), and the library's refusals as the viewer's problems.

The library plans, reads and encodes a space's points and names every chunk's id (`docs/design/data-path.md` §8). Who
asks, what a dataset is described as, what is kept and what an answer says it read are the viewer's, here and in the doors
(:mod:`viewer.api.v1.endpoints.atlas`, :mod:`viewer.api.v1.endpoints.chunks`).
"""

from __future__ import annotations

import functools
import gzip
from collections.abc import Callable, Generator, Sequence
from contextlib import contextmanager
from typing import Annotated, Any, Final

import lance
import pyarrow as pa
from fastapi import Header, Response

from lance_atlas import SELECTED_ROWS, Atlas, Channel, Distribution, GoneError, RangeError, Reads, Space, SpaceError, TableIdentity
from lance_atlas.distribution import NAMES_BYTES, NAMES_ROWS, READ_BYTES, READ_SECONDS, over_table
from workbench.exceptions import NotFoundError, ValidationError
from workbench.lancekit.answers import dataset_of
from workbench.lancekit.blobs import blobs_sized
from workbench.lancekit.cells import bytes_on_disk, size_in_words
from workbench.lancekit.descriptor import AtlasSpace, Declared
from workbench.lancekit.introspect import is_text_type
from workbench.lancekit.read_summary import columns_read, cut, read_apart, scan
from workbench.lancekit.registry import DatasetHandle


#: How a chunk is sent: its id fixes its bytes, so the person's browser keeps it for a year and never asks again.
LONG_LIVED: Final = {"Cache-Control": "private, max-age=31536000, immutable"}

AcceptEncoding = Annotated[str | None, Header(include_in_schema=False)]


def packed(body: bytes) -> bytes:
    """A map's points as they are kept and sent: gzip at its lowest level. A chunk of 921 kB is 164 kB of it for 3 ms, once,
    and a browser takes gzip from any address, where it takes zstd from a secure one alone."""
    return gzip.compress(body, 1, mtime=0)


def as_accepted(answer: Response, accept_encoding: str | None) -> Response:
    """``answer``, whose body is :func:`packed`, as its client takes it: so, or unpacked for one that takes no gzip. Its tag
    is a weak one, since it names the two alike."""
    answer.headers["Vary"] = "Accept-Encoding"
    if (tag := answer.headers.get("ETag")) is not None:
        answer.headers["ETag"] = f"W/{tag}"
    if answer.status_code == 304:
        return answer
    if _takes_gzip(accept_encoding or ""):
        answer.headers["Content-Encoding"] = "gzip"
        return answer
    answer.body = gzip.decompress(answer.body)
    answer.headers["Content-Length"] = str(len(answer.body))
    return answer


def _takes_gzip(accept_encoding: str) -> bool:
    for offer in accept_encoding.split(","):
        name, _, weight = offer.partition(";")
        if name.strip().lower() in ("gzip", "*"):
            return weight.replace(" ", "").lower() not in ("q=0", "q=0.0", "q=0.00", "q=0.000")
    return False


class SummarisedReads(Reads):
    """The library's reads, each told to the request's record."""

    def scan(self, source: lance.LanceDataset | lance.LanceFragment, **options: Any) -> pa.Table:
        return scan(source, **options)

    def take(self, ds: lance.LanceDataset, positions: Sequence[int], columns: Sequence[str]) -> pa.Table:
        columns_read(columns)
        return blobs_sized(read_apart("take", ds, functools.partial(super().take, ds, positions, columns)))

    def zones(self, ds: lance.LanceDataset, index: str) -> list[dict[str, Any]]:
        return read_apart("zones", ds, functools.partial(super().zones, ds, index))

    def bytes_on_disk(self, ds: lance.LanceDataset, column: str) -> int:
        return bytes_on_disk(ds).get(column, 0)


READS: Final = SummarisedReads()


@contextmanager
def as_problems() -> Generator[None]:
    """What the library refuses in it, as the problem the viewer answers."""
    try:
        yield
    except GoneError as exc:
        raise NotFoundError(str(exc)) from exc
    except (RangeError, SpaceError) as exc:
        raise ValidationError(str(exc)) from exc


#: Each bound of a distribution as an answer's read summary names it.
_CUTS: Final = {
    "bytes": ("bytes a distribution holds", f"{READ_BYTES >> 20} MiB of numbers, {NAMES_BYTES >> 20} MiB of names"),
    "seconds": ("seconds a distribution reads", f"{READ_SECONDS:g}"),
}
#: The bound on rows, by whether it is a selection's.
_ROWS: Final = {True: ("rows one selection reads", f"{SELECTED_ROWS:,}"), False: ("rows a table's names are read at", f"{NAMES_ROWS:,}")}


def counted(
    atlas: Atlas, column: str, check: Callable[[], None], *, rowids: Sequence[int] | None = None, of: int | None = None, like: Distribution | None = None
) -> Distribution:
    """How ``column`` is spread over ``atlas``'s table, or over ``rowids`` of a selection of ``of``, until ``check`` says nobody waits; each bound
    that cut it told to the request's summary."""
    with as_problems():
        found = atlas.distribution(column, rowids=rowids, of=of, like=like, check=check)
    return _cut_told(found, selected=rowids is not None)


#: The most bytes on disk of a text column that are read to list its values. One of few values is far under it, since Lance
#: writes each once a page (measured 2026-12-27: the topics of 10,000,000 rows take 0.3 MiB, those of 145,175 rows as much),
#: and one of sentences past it (those rows' texts take 563 MiB and 23), which would be read whole to list nothing.
LISTED_BYTES: Final = 4 * 1024 * 1024


def values_of(ds: lance.LanceDataset, column: str, check: Callable[[], None]) -> Distribution:
    """How ``column`` of ``ds`` is spread, as :func:`counted` says it of a map's table.

    Raises:
        ValidationError: It is a text of more than :data:`LISTED_BYTES` on disk, which is not read to be listed.
    """
    field = next((field for field in ds.schema if field.name == column), None)
    if field is not None and is_text_type(field.type) and not pa.types.is_dictionary(field.type):
        held = bytes_on_disk(ds)[column]
        if held > LISTED_BYTES:
            raise ValidationError(
                f"the values of {column!r} are not listed: they are {size_in_words(held)} of text, past the {size_in_words(LISTED_BYTES)} read to list them"
            )
    with as_problems():
        found = over_table(ds, column, READS, like=None, grouped=False, check=check)
    return _cut_told(found, selected=False)


def _cut_told(found: Distribution, *, selected: bool) -> Distribution:
    for bound in found.cut:
        cut(*(_ROWS[selected] if bound == "rows" else _CUTS[bound]))
    return found


def table_identity(handle: DatasetHandle, table: str, ds: lance.LanceDataset) -> TableIdentity:
    """``table`` as an answer's key names it, so a chunk's id is this dataset's alone."""
    return TableIdentity(dataset=dataset_of(handle), table=handle.qualified_table(table), location=ds.uri)


def described_space(declared: Declared, space: AtlasSpace, schema: pa.Schema) -> Space:
    """``space`` of a described dataset as the columns a table of ``schema`` holds of it: the doc key, the first title that
    is not it (none: a document is called by its key), the other keys, the cluster, and the declared channels, or the
    fields a search is filtered by where the space declares none."""
    present = set(schema.names)
    identity = declared.identity
    if identity.doc_key not in present:
        raise ValidationError(f"atlas table lacks the doc key column '{identity.doc_key}'")
    channels = [Channel(name=channel.name, column=column) for channel in space.channels if (column := channel.source(present)) is not None]
    if not channels:
        filterable = declared.search.filterable if declared.search is not None else []
        channels = [Channel(name=field, column=field) for field in dict.fromkeys(filterable) if field in present and field != identity.doc_key]
    keys = tuple(key for key in identity.key_fields if key != identity.doc_key and key in present)
    cluster = space.cluster if space.cluster in present else None
    return Space(
        name=space.name,
        x=space.x,
        y=space.y,
        document=identity.doc_key,
        keys=keys,
        label=next((field for field in declared.display.title if field != identity.doc_key and field in present), None),
        cluster=cluster,
        channels=tuple(channels),
    )
