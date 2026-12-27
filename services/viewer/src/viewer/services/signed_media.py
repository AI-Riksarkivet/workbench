"""Short signed URLs for one Lance blob cell, which a browser's ``<img>`` and ``<video>`` fetch with no token of their own.

A media element sends no ``Authorization`` header, and a DPoP-bound token cannot ride a URL. So the signing door (DPoP,
as every door) checks the person's own catalog read of the table at the version it resolved, and answers a URL naming
that one cell. The link is the permission: the viewer serves it reading exactly that cell as its own identity
(:class:`ServiceReads`), so no person's token is held for it, and any replica serves it. Lance owns most blobs as byte
ranges inside its own files (descriptor kinds 0 to 2, `lance_docs/lance/format/table/blob.md` § Descriptor Kinds), which
no store URL can address, so the viewer serves them all.

The URL's token is ``<payload>.<version>.<signature>``: the payload is the :class:`SignedBlob` as JSON (a cell and an
expiry, and nothing about the person), the signature the platform secret store's over the payload's encoded form, made
with the version of the viewer's transit key the store names (:class:`MediaLinks`). The private key never leaves the
store: the viewer asks it to sign a batch, as itself. A link is verified in the viewer, against the key's public
versions the store publishes (an ed25519 verification needs no secret), read again every `KEYS_MAX_AGE_SECONDS` and
whenever a link names a version not yet read. A key the store's operator rotates signs every new link with its new
version, while a link signed under an older one verifies until the operator retires that version
(`min_decryption_version`), refused within `KEYS_MAX_AGE_SECONDS` of it. Changing any field of the payload, or the
version, fails the signature.

MEASURED 2026-12-03 on the pinned OpenBao on loopback: verifying 100 links (a page of thumbnails) at the store took
70 to 93 ms and 100 store requests, a request for every range a video element fetches besides; in the viewer, 4 ms and
none. And a store that cannot be reached then stopped every media fetch, where the published keys keep serving.
"""

from __future__ import annotations

import base64
import hashlib
import logging
import threading
import time
from collections import OrderedDict
from typing import Final

import lance
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from lance import BlobFile
from pydantic import BaseModel, ConfigDict, ValidationError

from viewer.core.config import SERVICE_CELLS, SERVICE_OPENS
from workbench.exceptions import ForbiddenError, ServiceUnavailableError
from workbench.governed.secret_store import SecretStore, SecretStoreError, SecretStoreUnanswered
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.blob_reads import OpenedBlob, open_cell
from workbench.lancekit.catalog import translate_catalog_errors
from workbench.lancekit.introspect import TableAt
from workbench.lancekit.read_at import VersionAt
from workbench.lancekit.registry import DatasetRegistry, open_at, reusable_until
from workbench.sources import NamespaceSource, SjobodSource, TablesSource


log = logging.getLogger(__name__)


class SignedBlob(BaseModel):
    """What one signed URL serves: one cell (a catalog table id, a version, a stable row id, a column) until ``exp``.

    ``mime`` is what the signing door read beside the cell; ``None`` means the GET names the bytes by their magic.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    #: The source the table is read from (`workbench.sources`), whose kind decides the identity the GET reads as.
    source: str
    #: The person the URL was signed for: where the workbench decides who reads the source, the GET serves the cell only
    #: while they still may.
    reader: str
    table: list[str]
    #: The version the cell was read at (`workbench.lancekit.introspect.TableAt.written`): the row and the column are of
    #: that commit, so a table made again under the name serves nothing through the link.
    version: VersionAt
    row: int
    column: str
    mime: str | None
    exp: int

    @property
    def etag(self) -> str:
        """The strong ETag of bytes the table holds: a table version is immutable, so (table, version, row, column) names
        them."""
        return etag_of(self.source, *self.table, self.version, str(self.row), self.column)


def etag_of(*names: str) -> str:
    """The strong ETag of the bytes ``names`` name."""
    return f'"{hashlib.sha256("\x00".join(names).encode()).hexdigest()[:32]}"'


def now() -> float:
    """The clock a URL's expiry is measured on."""
    return time.time()


def elapsed() -> float:
    """The clock an open's reuse is measured on."""
    return time.monotonic()


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _input(payload: str) -> str:
    """What the store signs: the payload's encoded form, as transit takes its input (standard base64)."""
    return base64.b64encode(payload.encode("ascii")).decode()


#: How long the key's public versions, and the oldest not retired, are used before they are read again: the longest a
#: version the store's operator retired still verifies.
KEYS_MAX_AGE_SECONDS: Final = 30.0
#: How long the versions last read keep verifying while the store cannot be reached, past which a fetch answers 503.
KEYS_STALE_SECONDS: Final = 300.0
#: The least time between two reads a link naming an unknown version asks for, so forged versions cannot drive reads.
KEYS_UNKNOWN_READ_SECONDS: Final = 1.0


class _Keys(BaseModel):
    """The transit key's public versions not retired, as read at ``read_at``."""

    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    public: dict[int, Ed25519PublicKey]
    read_at: float


class MediaLinks:
    """Signs media links with the viewer's transit key in the secret store, and verifies them against its public
    versions. Thread-safe."""

    def __init__(self, store: SecretStore, transit: str, key: str) -> None:
        """``transit`` is the store's transit mount, ``key`` the key's name in it."""
        self._store = store
        self._sign = f"{transit}/sign/{key}"
        self._key = f"{transit}/keys/{key}"
        self._lock = threading.Lock()
        self._keys: _Keys | None = None
        self._tried_at = float("-inf")

    def sign(self, blobs: list[SignedBlob]) -> list[str]:
        """One URL token per blob, in order, signed by the store in one call.

        Raises:
            ServiceUnavailableError: the store signed nothing.
        """
        if not blobs:
            return []
        payloads = [_b64(blob.model_dump_json().encode()) for blob in blobs]
        try:
            answer = self._store.write(self._sign, {"batch_input": [{"input": _input(payload)} for payload in payloads]})
        except SecretStoreError as exc:
            log.warning("the secret store signed no media link", exc_info=True)
            raise ServiceUnavailableError("the media links cannot be signed now: the secret store did not sign them") from exc
        results = answer.data.get("batch_results")
        if not isinstance(results, list) or len(results) != len(payloads):
            raise ServiceUnavailableError("the media links cannot be signed now: the secret store answered no signatures")
        return [_token(payload, result) for payload, result in zip(payloads, results, strict=True)]

    def verify(self, token: str) -> SignedBlob:
        """The cell ``token`` names, when the store's key signed it with a version not retired and it has not expired.

        Every fetch is checked, a range of a media element's included, against the key's public versions read from the
        store at most `KEYS_MAX_AGE_SECONDS` ago, so a version the operator retires is refused within that.

        Raises:
            ForbiddenError: the token is malformed, not the key's signature over its payload, signed with a retired
                version, or expired.
            ServiceUnavailableError: the key's versions could not be read for `KEYS_STALE_SECONDS`.
        """
        payload, version, signature = _parts(token)
        blob = _blob(payload)
        if blob.exp <= now():
            raise ForbiddenError("the media URL has expired")
        public = self._public(version)
        if public is None:
            raise ForbiddenError("the media URL's signature is not one this viewer's key verifies")
        try:
            # What the store signed: the bytes its base64 input decodes to, the payload's encoded form.
            public.verify(signature, payload.encode("ascii"))
        except InvalidSignature as exc:
            raise ForbiddenError("the media URL's signature does not match") from exc
        return blob

    def _public(self, version: int) -> Ed25519PublicKey | None:
        """The public key of ``version``, or ``None`` when the store has it retired or never issued it."""
        with self._lock:
            keys = self._keys
            at = now()
            fresh = keys is not None and at - keys.read_at < KEYS_MAX_AGE_SECONDS
            unknown = keys is not None and version not in keys.public and at - self._tried_at >= KEYS_UNKNOWN_READ_SECONDS
            if not fresh or unknown:
                self._tried_at = at
                try:
                    keys = self._keys = self._read(at)
                except SecretStoreError:
                    if keys is None or at - keys.read_at >= KEYS_STALE_SECONDS:
                        log.warning("the secret store published no media-link key", exc_info=True)
                        raise ServiceUnavailableError("the media URL cannot be checked now") from None
                    log.warning("the secret store published no media-link key; the versions read %.0f s ago verify", at - keys.read_at, exc_info=True)
            return None if keys is None else keys.public.get(version)

    def _read(self, at: float) -> _Keys:
        answer = self._store.read(self._key)
        versions = answer.data.get("keys")
        oldest = answer.data.get("min_decryption_version")
        if not isinstance(versions, dict) or not isinstance(oldest, int):
            raise SecretStoreUnanswered(f"the secret store answered {self._key} with no key versions")
        public: dict[int, Ed25519PublicKey] = {}
        for name, entry in versions.items():
            encoded = entry.get("public_key") if isinstance(entry, dict) else None
            if str(name).isdigit() and int(name) >= oldest and isinstance(encoded, str):
                try:
                    public[int(name)] = Ed25519PublicKey.from_public_bytes(base64.b64decode(encoded))
                except ValueError as exc:
                    raise SecretStoreUnanswered(f"the secret store answered {self._key} with a key that is not ed25519") from exc
        return _Keys(public=public, read_at=at)


def _token(payload: str, result: object) -> str:
    signature = result.get("signature") if isinstance(result, dict) else None
    prefix, _, encoded = signature.rpartition(":") if isinstance(signature, str) else ("", "", "")
    version = prefix.removeprefix("vault:v")
    if not prefix.startswith("vault:v") or not version.isdigit() or not encoded:
        raise ServiceUnavailableError("the media links cannot be signed now: the secret store answered no signature")
    return f"{payload}.{version}.{_b64(base64.b64decode(encoded))}"


def _parts(token: str) -> tuple[str, int, bytes]:
    payload, version, signature = (*token.split("."), "", "")[:3] if token.count(".") == 2 else ("", "", "")
    if not payload or not version.isascii() or not version.isdigit() or len(version) > 9 or not signature:
        raise ForbiddenError("the media URL is malformed")
    try:
        return payload, int(version), _unb64(signature)
    except (ValueError, UnicodeEncodeError) as exc:
        raise ForbiddenError("the media URL is malformed") from exc


def _blob(payload: str) -> SignedBlob:
    try:
        return SignedBlob.model_validate_json(_unb64(payload))
    except (ValueError, UnicodeEncodeError, ValidationError) as exc:
        raise ForbiddenError("the media URL is malformed") from exc


class _Open(BaseModel):
    model_config = ConfigDict(arbitrary_types_allowed=True)

    ds: lance.LanceDataset
    until: float


#: A signed table at a version, as :class:`ServiceReads` holds it open: its source, its id and the version.
type _Table = tuple[str, tuple[str, ...], str]


def _table_of(signed: SignedBlob) -> _Table:
    return signed.source, tuple(signed.table), signed.version


class _Kept(BaseModel):
    """A blob cell held open, and the media type its first bytes name, once a link that states none has had them read."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    file: BlobFile
    sniffed: str | None = None


class ServiceReads:
    """The viewer's own opens of signed tables, one per (table, version), each reused until shortly before its vend expires,
    and the blob cells read of them.

    Each is on its source's session, so what a page's own reads brought in serves its pictures too. A signed GET then costs no DescribeTable while its table's open lasts,
    however many cells of the table a page shows.

    A film is read in many ranges, and looking a cell up asks the store twice, one after the other, before its first byte
    (its descriptor, then Lance's own take). So a cell's handle is kept beside the open it was taken from, as
    `lance_docs/lance/guide/blob.md` § Read through handles you already hold says, and serves that version alone. Nothing
    is decided by it: the door checks the link and its reader at every range, whatever is held. It goes with its open,
    after a read of it that failed, or unread past `SERVICE_CELLS`. Only bytes the table holds are kept: an object outside
    it may be another by the next range.
    """

    def __init__(self, registry: DatasetRegistry) -> None:
        self._lock = threading.Lock()
        self._opens: OrderedDict[_Table, _Open] = OrderedDict()
        self._cells: OrderedDict[tuple[_Table, str, int], _Kept] = OrderedDict()
        self._registry = registry
        #: The tables the viewer was found to be let read, each until the open that found it lapses.
        self._readable: OrderedDict[tuple[str, tuple[str, ...]], float] = OrderedDict()

    def require_readable(self, source: SjobodSource | NamespaceSource | TablesSource, caller: LakehouseCaller, table: list[str], version: str) -> None:
        """Open ``source``'s ``table`` as ``caller`` (the viewer's own identity), unless it was found readable a while ago: a
        link to a cell of it serves nothing else. The open is let go of, so what a link serves is still asked for as it is
        served.

        Raises:
            ForbiddenError: The catalog does not let the viewer read it, or NotFoundError where it does not even say so.
        """
        key = (source.name, tuple(table))
        with self._lock:
            if self._readable.get(key, 0.0) > elapsed():
                return
        with translate_catalog_errors():
            ds = open_at(source, caller, table, TableAt.parse(version), self._registry.session(source))
        with self._lock:
            self._readable[key] = reusable_until(ds.initial_storage_options, clock=elapsed)
            self._readable.move_to_end(key)
            while len(self._readable) > SERVICE_OPENS:
                self._readable.popitem(last=False)

    def dataset(self, source: SjobodSource | NamespaceSource | TablesSource, caller: LakehouseCaller, table: list[str], version: str) -> lance.LanceDataset:
        """``source``'s ``table`` at ``version``, opened as ``caller`` (the viewer's own identity) on the storage options
        the catalog vends it (`workbench.lancekit.registry.open_at`)."""
        key = (source.name, tuple(table), version)
        with self._lock:
            cached = self._opens.get(key)
            if cached is not None and cached.until > elapsed():
                self._opens.move_to_end(key)
                return cached.ds
        with translate_catalog_errors():
            ds = open_at(source, caller, table, TableAt.parse(version), self._registry.session(source))
        with self._lock:
            self._drop_cells(key)
            self._opens[key] = _Open(ds=ds, until=reusable_until(ds.initial_storage_options, clock=elapsed))
            self._opens.move_to_end(key)
            while len(self._opens) > SERVICE_OPENS:
                self._drop_cells(self._opens.popitem(last=False)[0])
        return ds

    def _drop_cells(self, table: _Table) -> None:
        """Let go of ``table``'s cells, which hold its open; under the lock."""
        for key in [key for key in self._cells if key[0] == table]:
            del self._cells[key]

    def kept(self, signed: SignedBlob) -> _Kept | None:
        """The cell ``signed`` names, where an earlier range left it open. Many ranges may read it at once, so nobody
        closes it: the last to let go of it does."""
        key = (_table_of(signed), signed.column, signed.row)
        with self._lock:
            if key not in self._cells:
                return None
            self._cells.move_to_end(key)
            return self._cells[key]

    def open_cell(self, ds: lance.LanceDataset, signed: SignedBlob, source: SjobodSource | NamespaceSource | TablesSource) -> OpenedBlob | None:
        """The cell ``signed`` names (`workbench.lancekit.blob_reads.open_cell`), kept for the next range while ``ds`` is
        the open held of its table."""
        opened = open_cell(ds, signed.column, signed.row, source)
        if opened is not None and isinstance(opened.file, BlobFile) and not opened.external:
            table = _table_of(signed)
            with self._lock:
                if (held := self._opens.get(table)) is not None and held.ds is ds:
                    self._cells[table, signed.column, signed.row] = _Kept(file=opened.file)
                    while len(self._cells) > SERVICE_CELLS:
                        self._cells.popitem(last=False)
        return opened

    def sniffed(self, signed: SignedBlob, mime: str) -> None:
        """Keep beside the cell ``signed`` names the media type its bytes name, so its next range reads none to tell it."""
        with self._lock:
            if (held := self._cells.get((_table_of(signed), signed.column, signed.row))) is not None:
                held.sniffed = mime

    def forget(self, signed: SignedBlob) -> None:
        """Let go of the cell ``signed`` names, a read of which failed."""
        with self._lock:
            self._cells.pop((_table_of(signed), signed.column, signed.row), None)

    def close(self) -> None:
        with self._lock:
            self._cells.clear()
            self._opens.clear()
