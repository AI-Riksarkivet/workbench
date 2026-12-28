"""Signed media URLs: a batch of them for the person (``POST /api/signed-media``), and the cell each one serves
(``GET /api/signed-media/{token}``).

The batch door is a door like any other: a verified person, and every cell it names resolved as that person, from their
own catalog read of the table at the version it names, so a cell the catalog does not let them read is never named; nor
is one of a table the viewer itself may not read, whose link would serve nothing (:class:`_Served`).
The link is then the permission (owner decision on #9): the GET reads exactly the signed cell, at the signed version, as
the viewer's own identity, its pod's projected ServiceAccount token (`workbench.governed.deps.lakehouse_service_caller`),
for as long as the signature is valid (`viewer.services.signed_media`). No person's token is held for it, so any replica
serves it, and the viewer's ServiceAccount must hold a read grant on what its people may sign.

Every answer is sandboxed (``Content-Security-Policy: sandbox; default-src 'none'``, ``X-Content-Type-Options:
nosniff``), and a stored type a browser would run is served as an attachment (`media_bytes.served_media_type`). A ``Range`` is a
206. Bytes the table holds are answered ``Cache-Control: private, max-age=<the URL's remaining life>, immutable`` with a
strong ETag of (table, version, row, column). An external object's may change while the table's version stays, so they
are ``no-cache``: the browser asks again before each use, by a strong ETag of what was seen of the file. A range asked
under another ETag than the bytes have now (``If-Range``, RFC 9110 § 13.1.5) is answered by the whole of them, so no two
halves of different files are joined. An object in a store carries no ETag, since its handle tells nothing of it: one
replaced while it is read is told only by its size (`packages/timeline/src/film/byte-source.ts`). ``private`` because
each serve asks again whether the person the URL was signed for may still read its source: a shared cache would go on
serving the bytes to anyone holding the URL after that person stopped being a reader, and only the browser that asked
keeps them.

Every cell is served here, External blobs too: presigning an External blob's URI would hand the browser a store URL,
which needs the store reachable from browsers and a raw S3 client this repository bans. An External blob is signed and
served only where its source declares its media, and one that is not there is refused at signing with where it was
looked for (`workbench.lancekit.blob_reads`), so the player says why.
"""

from __future__ import annotations

import logging
import math
from collections.abc import Callable, Hashable, Iterator
from typing import Annotated, Literal, cast

import lance
import pyarrow as pa
from fastapi import APIRouter, Header, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from viewer.api.security import CallerDep, CheckerDep, CurrentSubject, SettingsDep
from viewer.services import signed_media
from viewer.services.media_bytes import SNIFF_BYTES, ByteRange, RangeVerdict, parse_range, served_media_type, sniff_media_type
from viewer.services.signed_media import MediaLinks, ServiceReads, SignedBlob
from workbench.exceptions import DomainError, ForbiddenError, NotFoundError, ServiceUnavailableError, StoreRefusedError
from workbench.governed.deps import lakehouse_service_caller
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.absence import reads_as_absent
from workbench.lancekit.blob_reads import MediaFileUnreadable, OpenedBlob, open_blob
from workbench.lancekit.blobs import is_blob_field
from workbench.lancekit.catalog import translate_catalog_errors
from workbench.lancekit.confined import OutsideDeclaredLocations, OutsideDeclaredMedia
from workbench.lancekit.introspect import TableAt
from workbench.lancekit.keys import key_is, validate_doc_key
from workbench.lancekit.read_at import AtParam, VersionAt, VersionGoneError
from workbench.lancekit.read_summary import scan
from workbench.lancekit.registry import DatasetHandle, DescribedAnewError, open_once, reason_for, table_dataset
from workbench.media.deps import StateDep
from workbench.media.frames import document_is_its_thumbnail, frame_row
from workbench.media.read_route import ReadRoute
from workbench.media.source_gate import may_read, require_read
from workbench.media.state import AppState, dataset_handle
from workbench.outage import reads_as_store_refusal
from workbench.sources import Located, NamespaceSource, SjobodSource, TablesSource, require_bases_declared


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/signed-media", tags=["media"], route_class=ReadRoute)

#: The most URLs one batch asks for: a page of thumbnails, not a corpus.
MAX_BATCH = 200
_READ_CHUNK = 1 << 20
#: The largest plain binary cell a URL serves. Such a cell has no take path and no length short of its bytes, so a GET
#: reads it whole. Blob cells stream in bounded ranges and have no such limit.
MAX_PLAIN_CELL_BYTES = 16 * 1024 * 1024
#: What every answer of the GET door carries besides its type's own headers: a payload a writer chose is never a
#: document that runs anything, even when opened directly (CSP Level 3 § sandbox).
_SANDBOXED = {"Content-Security-Policy": "sandbox; default-src 'none'", "X-Content-Type-Options": "nosniff"}


class DocumentItem(BaseModel):
    """A document's media or thumbnail, in the request's dataset."""

    role: Literal["media", "thumbnail"]
    doc_id: str


class FrameItem(BaseModel):
    """An item's frame, or its frame's thumbnail (the frame itself where its row holds none), in the request's dataset: its
    document's key, and a value for each other field an item is named by (`Identity.item_fields`), as text, which holds a
    64-bit number whole."""

    role: Literal["frame", "frame_thumbnail"]
    doc_id: str
    keys: list[str] = Field(default_factory=list, max_length=16)
    frame_idx: int = Field(default=0, ge=0)


class CellItem(BaseModel):
    """Any table's binary or blob cell, by its qualified table name, column, Lance row id and the version its row was
    read at: what a plain table's row detail previews (`viewer.services.plain_rows`)."""

    role: Literal["cell"]
    table: str = Field(min_length=1)
    column: str = Field(min_length=1)
    row: int = Field(ge=0)
    version: VersionAt


type MediaItem = Annotated[DocumentItem | FrameItem | CellItem, Field(discriminator="role")]


class MediaUrlRequest(BaseModel):
    #: The dataset documents and frames are in; a request naming only cells needs none.
    dataset: str | None = None
    items: list[MediaItem] = Field(min_length=1, max_length=MAX_BATCH)


class MediaUrl(BaseModel):
    """One item's answer: its URL and when that stops serving (Unix seconds), or why there is none."""

    url: str | None = None
    expires_at: int | None = None
    #: How many bytes the URL serves, where the person's own read opened them: a blob's, never a plain binary cell's.
    size: int | None = None
    detail: str | None = None


class MediaUrls(BaseModel):
    """One answer per requested item, in the request's order."""

    urls: list[MediaUrl]


class _Cell(BaseModel):
    source: str
    table: list[str]
    column: str
    row: int
    version: str
    mime: str | None
    size: int | None


def _document_cell(handle: DatasetHandle, item: DocumentItem) -> _Cell:
    declared = handle.declared
    binding = declared.document
    if binding is None:
        raise NotFoundError("the dataset declares no documents table")
    if item.role == "media":
        column, mime_column, default_mime = binding.media_blob, binding.mime, "application/octet-stream"
    elif document_is_its_thumbnail(handle):
        column, mime_column, default_mime = binding.media_blob, binding.mime, "image/jpeg"
    elif binding.thumbnail is None:
        raise NotFoundError(handle.descriptor.why_without("document.thumbnail") or "the dataset declares no thumbnails")
    else:
        column, mime_column, default_mime = binding.thumbnail, binding.thumbnail_mime, "image/jpeg"
    ds = table_dataset(handle, binding.table)
    columns = [mime_column] if mime_column else []
    found = scan(ds, columns=columns, filter=key_is(ds.schema, declared.identity.doc_key, validate_doc_key(declared, item.doc_id)), with_row_id=True, limit=1)
    if found.num_rows == 0:
        raise NotFoundError("doc_id not found")
    row = int(found.column("_rowid")[0].as_py())
    size = _payload_size(ds, column, row, "this document", handle.source)
    mime = found.column(mime_column)[0].as_py() if mime_column else None
    return _Cell(
        source=handle.source.name,
        table=handle.table_id(binding.table),
        column=column,
        row=row,
        version=TableAt.of(ds).written,
        mime=mime or default_mime,
        size=size,
    )


def _frame_cell(handle: DatasetHandle, item: FrameItem) -> _Cell:
    frame = frame_row(handle, [item.doc_id, *item.keys], item.frame_idx, small=item.role == "frame_thumbnail")
    return _Cell(
        source=handle.source.name,
        table=handle.table_id(frame.table),
        column=frame.column,
        row=frame.row,
        version=TableAt.of(frame.ds).written,
        mime=frame.mime,
        size=_payload_size(frame.ds, frame.column, frame.row, "this frame", handle.source),
    )


def _payload_size(ds: lance.LanceDataset, column: str, row: int, what: str, source: SjobodSource | NamespaceSource | TablesSource) -> int | None:
    """How many bytes a cell holds, and a refusal of one that holds nothing (404), without reading them: a blob cell by
    opening it, which refuses media its source does not admit (403) and a media file that is not there (404,
    `workbench.lancekit.blob_reads`); a plain binary cell by its row alone, its size not known. Lance reads such a cell
    only whole, even to test it for null (measured 2026-11-16 on pylance 13.0.0: ``IS NOT NULL`` on a 300 MiB cell
    peaked 634 MiB), so whether it holds bytes, and whether they are few enough to serve, is answered by the serve, which
    has to read them anyway."""
    if is_blob_field(ds.schema.field(column)):
        blob = open_blob(ds, column, row, source)
        if blob is None:
            raise NotFoundError(f"{what} holds no {column!r} payload")
        size = blob.size()
        blob.close()
        return size
    if scan(ds, columns=[], filter=f"_rowid = {int(row)}", with_row_id=True, limit=1).num_rows == 0:
        raise NotFoundError(f"{what} holds no {column!r} payload")
    return None


def _open_table(state: AppState, caller: LakehouseCaller, located: Located, at: TableAt) -> lance.LanceDataset:
    """The table at ``at``, opened for this request alone, through its source's
    namespace as the person, on what that namespace vends them: never by an address a request names, and never on a store
    credential of the viewer's."""
    try:
        with translate_catalog_errors():
            return open_once(located.source, caller, located.identifier, state.registry.session(located.source), at)
    except (ValueError, OSError) as exc:
        if reads_as_absent(exc):
            raise NotFoundError(f"the catalog does not know table {located.identifier[-1]!r}") from exc
        raise


def _table_cell(state: AppState, caller: LakehouseCaller, item: CellItem, asked: _AskedOnce) -> _Cell:
    """The cell, read as the person at the version named: its column must hold bytes and its row must be there
    (`_payload_size`)."""
    try:
        located = state.settings.sources.table_named(item.table)
    except ValueError as exc:
        raise NotFoundError(f"no table {item.table!r}: {exc}") from exc
    at = TableAt.parse(item.version)
    ds = asked.once(("table", item.table, at), lambda: _open_table(state, caller, located, at))
    if item.column not in ds.schema.names:
        raise NotFoundError(f"{item.table!r} has no column {item.column!r}")
    field = ds.schema.field(item.column)
    if not is_blob_field(field) and not (pa.types.is_binary(field.type) or pa.types.is_large_binary(field.type)):
        raise NotFoundError(f"column {item.column!r} of {item.table!r} holds no bytes to serve")
    size = _payload_size(ds, item.column, item.row, f"row {item.row} of {item.table!r}", located.source)
    return _Cell(source=located.source.name, table=located.identifier, column=item.column, row=item.row, version=TableAt.of(ds).written, mime=None, size=size)


class _AskedOnce:
    """What one batch asked of the catalog and the store, each asked once whatever came of it: one that does not answer
    keeps the batch's thread for one wait, not for one an item."""

    def __init__(self) -> None:
        self._answers: dict[Hashable, object] = {}
        self._failures: dict[Hashable, Exception] = {}
        self._logged: list[Exception] = []

    def once[T](self, what: Hashable, ask: Callable[[], T]) -> T:
        if (failed := self._failures.get(what)) is not None:
            raise failed.with_traceback(None)
        if what not in self._answers:
            try:
                self._answers[what] = ask()
            except Exception as exc:
                self._failures[what] = exc
                raise
        return cast("T", self._answers[what])

    def log(self, failed: Exception) -> None:
        """Log ``failed`` the first time the batch meets it."""
        if not any(failed is logged for logged in self._logged):
            self._logged.append(failed)
            logger.warning("a media item could not be signed", exc_info=failed)


class _Served:
    """Whether the viewer itself may read the tables one batch signs cells of: a link is served by the viewer's own read
    (:func:`_open_cell`)."""

    def __init__(self, state: AppState, service: LakehouseCaller, asked: _AskedOnce) -> None:
        self._state = state
        self._service = service
        self._asked = asked

    def require(self, cell: _Cell) -> None:
        """Refuse a cell whose link would serve nothing, since the lakehouse does not let the viewer read its table: a
        lakehouse says so, or says it knows no such table, which the person has just read.

        Raises:
            ForbiddenError: The viewer may not read the cell's table.
        """
        self._asked.once(("served", cell.source, tuple(cell.table)), lambda: self._ask(cell))

    def _ask(self, cell: _Cell) -> None:
        source = self._state.settings.sources.named(cell.source)
        try:
            _service_reads(self._state).require_readable(source, self._service, cell.table, cell.version)
        except (ForbiddenError, NotFoundError) as exc:
            logger.warning("the viewer may not read a table a person asked media of", extra={"error": type(exc).__name__})
            raise ForbiddenError(
                f"You may read the table {cell.table[-1]}, but the workbench may not, so it cannot show its media. "
                "Ask whoever runs the lakehouse to give the workbench's viewer access."
            ) from exc


def _sign_all(
    state: AppState, caller: LakehouseCaller, service: LakehouseCaller, reader: str, body: MediaUrlRequest, links: MediaLinks, ttl: int, at: list[str] | None
) -> MediaUrls:
    """One answer per item: a URL, or why there is none. One item that cannot be signed (absent, refused, unreadable right
    now) is that item's answer, never the batch's; the cells found are signed together, in one call to the store. A
    dataset's item is read at the versions ``at`` names (`workbench.lancekit.read_at`), and its link names the version
    read; versions the read cannot use refuse the batch, as they refuse any read of the dataset, and a dataset found
    described anew has it read once more (`workbench.media.read_route`)."""
    asked = _AskedOnce()
    served = _Served(state, service, asked)
    expires_at = math.floor(signed_media.now()) + ttl
    urls: list[MediaUrl] = []
    blobs: list[tuple[int, SignedBlob]] = []
    for item in body.items:
        try:
            if isinstance(item, CellItem):
                cell = _table_cell(state, caller, item, asked)
            else:
                handle = asked.once("dataset", lambda: dataset_handle(state, body.dataset, caller, at=at))
                cell = _document_cell(handle, item) if isinstance(item, DocumentItem) else _frame_cell(handle, item)
            served.require(cell)
        except (VersionGoneError, DescribedAnewError):
            raise
        except NotFoundError as exc:
            urls.append(MediaUrl(detail=exc.detail))
            continue
        except (OutsideDeclaredMedia, OutsideDeclaredLocations, ForbiddenError, MediaFileUnreadable) as exc:
            urls.append(MediaUrl(detail=str(exc)))
            continue
        except Exception as exc:
            asked.log(exc)
            urls.append(MediaUrl(detail=f"this item could not be signed: {reason_for(exc)}"))
            continue
        blobs.append((len(urls), SignedBlob(exp=expires_at, reader=reader, **cell.model_dump(exclude={"size"}))))
        urls.append(MediaUrl(expires_at=expires_at, size=cell.size))
    for (place, _blob), token in zip(blobs, links.sign([blob for _place, blob in blobs]), strict=True):
        urls[place] = urls[place].model_copy(update={"url": f"{router.prefix}/{token}"})
    return MediaUrls(urls=urls)


@router.post("")
async def sign_media_urls(
    request: Request,
    body: MediaUrlRequest,
    caller: CallerDep,
    subject: CurrentSubject,
    check: CheckerDep,
    state: StateDep,
    settings: SettingsDep,
    at: AtParam = None,
) -> MediaUrls:
    """Short signed URLs for the cells a page shows, each resolved by the person's own read; an item naming none says why, one
    whose table the viewer itself may not read among them, since the viewer serves the link as itself.
    A source the workbench decides for is signed only for one of its readers (403 otherwise)."""
    named = [body.dataset or state.settings.default_dataset or "", *(item.table for item in body.items if isinstance(item, CellItem))]
    await require_read(state.settings.sources, check, subject, [name for name in named if name])
    return await run_in_threadpool(
        _sign_all, state, caller, lakehouse_service_caller(request, settings), subject, body, media_links(state), settings.media_url_ttl_seconds, at
    )


def media_links(state: AppState) -> MediaLinks:
    """The viewer's signer, built with its state (`viewer.main.create_viewer_state`), or 503 when it names no key."""
    links = state.media_links
    if links is None:
        raise ServiceUnavailableError("this viewer signs no media link: set VIEWER_MEDIA_LINK_TRANSIT and WORKBENCH_SECRET_STORE_*")
    if not isinstance(links, MediaLinks):
        raise TypeError(f"the viewer's media links are signed by MediaLinks, not {type(links).__name__}")
    return links


def _service_reads(state: AppState) -> ServiceReads:
    """The viewer's own opens, built with its state (`viewer.main.create_viewer_state`)."""
    reads = state.service_reads
    if not isinstance(reads, ServiceReads):
        raise TypeError(f"the viewer's state holds no ServiceReads but {type(reads).__name__}")
    return reads


class _OpenCell(BaseModel):
    """The signed cell's bytes as a size, a range reader and a close, the media type they are stored as, and what names them."""

    size: int
    read: Callable[[int, int], bytes]
    close: Callable[[], None]
    mime: str
    #: Whether the bytes are the table's own, which its signed version holds as they are.
    lasting: bool
    #: Their strong ETag; none for an external object whose store tells nothing of it.
    etag: str | None
    #: Whether an earlier range left it open, so nothing has asked the store for it since.
    kept: bool = False


def _open_cell(state: AppState, caller: LakehouseCaller, signed: SignedBlob) -> _OpenCell:
    """Exactly the signed cell, at the signed version, as the viewer's own identity."""
    source = state.settings.sources.named(signed.source)
    reads = _service_reads(state)
    ds: lance.LanceDataset = reads.dataset(source, caller, signed.table, signed.version)
    with translate_catalog_errors():
        require_bases_declared(ds, source, signed.table[-1])
    if signed.column not in ds.schema.names:
        raise NotFoundError("the media URL names a column the table does not hold")
    lasting, etag, kept = True, signed.etag, None
    if is_blob_field(ds.schema.field(signed.column)):
        kept = reads.kept(signed)
        opened = OpenedBlob(file=kept.file, external=False) if kept is not None else reads.open_cell(ds, signed, source)
        if opened is None:
            raise NotFoundError("no payload for this media URL")
        size, read, close = opened.file.size(), opened.file.read_range, opened.file.close
        if opened.external:
            lasting, etag = False, None if opened.seen is None else signed_media.etag_of(opened.seen)
        else:
            # Other ranges may be reading the same handle: it closes when the last of them lets go of it.
            read, close = _forgotten_when_it_fails(reads, signed, read), _nothing
    else:
        # A plain binary column has no take path and no range: a scan of the one row, by its stable id, reads the cell
        # whole, and one past the cap is not served.
        found = scan(ds, columns=[signed.column], filter=f"_rowid = {int(signed.row)}", limit=1)
        if found.num_rows == 0 or not found.column(signed.column)[0].is_valid:
            raise NotFoundError("no payload for this media URL")
        # As Lance answered it, never copied: the cell is held twice over while it is read already.
        payload: pa.Buffer = found.column(signed.column)[0].as_buffer()
        size = payload.size
        if size > MAX_PLAIN_CELL_BYTES:
            raise NotFoundError(f"this payload is plain binary over {MAX_PLAIN_CELL_BYTES} bytes, too large to serve whole")

        def read(offset: int, length: int) -> bytes:
            return payload.slice(offset, length).to_pybytes()

        close = _nothing

    try:
        mime = signed.mime or (kept.sniffed if kept is not None else None)
        if mime is None:
            mime = sniff_media_type(read(0, min(SNIFF_BYTES, size)))
            reads.sniffed(signed, mime)
    except BaseException:
        close()
        raise
    return _OpenCell(size=size, read=read, close=close, mime=mime, lasting=lasting, etag=etag, kept=kept is not None)


def _nothing() -> None:
    return None


def _forgotten_when_it_fails(reads: ServiceReads, signed: SignedBlob, read: Callable[[int, int], bytes]) -> Callable[[int, int], bytes]:
    """``read``, after whose failure the next range of ``signed`` opens its cell again."""

    def reading(offset: int, length: int) -> bytes:
        try:
            return read(offset, length)
        except BaseException:
            reads.forget(signed)
            raise

    return reading


def _begun(state: AppState, caller: LakehouseCaller, signed: SignedBlob, cell: _OpenCell, start: int, end: int) -> tuple[_OpenCell, bytes]:
    """The cell and the first bytes of ``[start, end]``, read before any is promised: a kept cell's opening says nothing of
    whether the store still answers for it. One that fails is opened again, once."""
    length = min(_READ_CHUNK, end - start + 1)
    try:
        return cell, cell.read(start, length)
    except (OSError, ValueError):
        cell = _open_cell(state, caller, signed)
        return cell, cell.read(start, length)


def _stream(cell: _OpenCell, start: int, end: int, first: bytes = b"") -> Iterator[bytes]:
    """The inclusive ``[start, end]`` byte range, in bounded reads, ``first`` its bytes read already; the cell is closed when
    the stream ends or is dropped."""
    try:
        if first:
            yield first
        offset = start + len(first)
        while offset <= end:
            length = min(_READ_CHUNK, end - offset + 1)
            yield cell.read(offset, length)
            offset += length
    finally:
        cell.close()


def _not_read(exc: OSError) -> DomainError:
    """What a cell whose bytes the store did not give is answered with: that it refused the viewer's key; else, of an
    External blob whose object cannot be read, that it is absent, as the media routes answer it."""
    return StoreRefusedError() if reads_as_store_refusal(exc) else NotFoundError("media not available")


@router.get("/{token}")
async def serve_signed_media(
    token: str,
    request: Request,
    state: StateDep,
    settings: SettingsDep,
    check: CheckerDep,
    range_header: Annotated[str | None, Header(alias="range")] = None,
    if_range: Annotated[str | None, Header()] = None,
    if_none_match: Annotated[str | None, Header()] = None,
) -> Response:
    """The one cell ``token`` names; its signature is its only credential. Refused (403) when the token is not this viewer's
    signature over what it names, or has expired."""
    signed = await run_in_threadpool(media_links(state).verify, token)
    try:
        source = state.settings.sources.named(signed.source)
    except ValueError as exc:
        raise NotFoundError("the media URL names a source this viewer does not read") from exc
    if not await may_read(state.settings.sources, check, signed.reader, source.name):
        # The link is the permission only while its reader may still read the source the workbench decides for.
        raise ForbiddenError("the person this media URL was signed for may no longer read its source")
    caller = lakehouse_service_caller(request, settings)
    try:
        cell = await run_in_threadpool(_open_cell, state, caller, signed)
    except OSError as exc:
        raise _not_read(exc) from exc
    left = max(0, signed.exp - math.ceil(signed_media.now()))
    headers = {**_SANDBOXED, "Accept-Ranges": "bytes", "Cache-Control": f"private, max-age={left}, immutable" if cell.lasting else "private, no-cache"}
    if cell.etag is not None:
        headers["ETag"] = cell.etag
        if if_none_match is not None and cell.etag in (tag.strip() for tag in if_none_match.split(",")):
            cell.close()
            return Response(status_code=304, headers=headers)
    media_type, safety = served_media_type(cell.mime)
    headers |= safety
    # A range is of the bytes the browser holds the other part of, or it is the whole.
    joins = if_range is None or if_range.strip() == cell.etag
    rng = parse_range(range_header, cell.size) if range_header and joins else RangeVerdict.IGNORE
    if rng is RangeVerdict.UNSATISFIABLE:
        cell.close()
        return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{cell.size}"})
    start, end = (rng.start, rng.end) if isinstance(rng, ByteRange) else (0, cell.size - 1)
    first = b""
    if cell.kept and end >= start:
        try:
            cell, first = await run_in_threadpool(_begun, state, caller, signed, cell, start, end)
        except OSError as exc:
            raise _not_read(exc) from exc
    if isinstance(rng, ByteRange):
        return StreamingResponse(
            _stream(cell, start, end, first),
            status_code=206,
            media_type=media_type,
            headers={**headers, "Content-Length": str(rng.end - rng.start + 1), "Content-Range": f"bytes {rng.start}-{rng.end}/{cell.size}"},
        )
    return StreamingResponse(_stream(cell, start, end, first), media_type=media_type, headers={**headers, "Content-Length": str(cell.size)})
