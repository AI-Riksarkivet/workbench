"""The platform's object store as an export reaches it: short-lived keys for one export's own keys, and the Lance table and
the card it writes there (ADR 0039).

**The annotator holds no store key.** Each session is exchanged at the store's STS by AssumeRoleWithWebIdentity on the
pod's projected ServiceAccount token for the store's audience (`ANNOTATOR_EXPORT_STORE_TOKEN_FILE`, read at every
exchange): the store verifies the token against the cluster's issuer and grants the canned policy its subject names, and
the exchange narrows that grant further with a session policy naming the one export's own keys
(:func:`session_policy`). So a session can write nothing but the export it was asked for, and it ends on its own: 900 s
by default, exchanged again at half of it.

The store is the enforcement. The workbench's declared grant (`ANNOTATOR_EXPORT_GRANTS`) refuses a target before
anything is written (`annotator.projects.exports.require_granted`); a refusal the store answers (an exchange it refuses, a
write its policy denies) is :class:`ExportRefused` with the same plain reason, never retried.

The STS exchange and the card's one PUT go through botocore's own clients (an unsigned STS client, and an S3 client signed
with the session's keys), bounded like every call here; the table is written by Lance itself on the session's storage
options, path-style, as RustFS answers (measured on RustFS 1.0.3, 2026-12-03: a create and appends through a session
narrowed to its prefix, a write outside it refused `AccessDenied`).
"""

from __future__ import annotations

import json
import logging
import re
import time
from pathlib import Path
from typing import Any, Final

import lance
import pyarrow as pa
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session as BotocoreSession
from pydantic import BaseModel, ConfigDict

from workbench.exceptions import ForbiddenError, ServiceUnavailableError


logger = logging.getLogger(__name__)
#: botocore's DEBUG records carry each request's parameters and each response's body: the web-identity token sent to
#: the STS and the keys it answers (measured at WORKBENCH_LOG_LEVEL=DEBUG, botocore 1.43, 2026-12-03). Its loggers stay at
#: INFO whatever the process's level, so no log line holds a credential.
logging.getLogger("botocore").setLevel(logging.INFO)

#: The bounds on every request to the store, botocore's and Lance's alike: what one may take to connect, and in all, which
#: covers a part of a table's upload (5 MiB at the least). A store that accepts and never answers then ends the exchange
#: and the card's PUT in about a minute and a half, and a read or a write of the table, which Lance asks for some twelve
#: times, in about four (measured 2027-01-01, pylance 15.0.0; its own defaults, 30 s and three retries, took twelve).
_CONNECT_TIMEOUT_S: Final = 5
_REQUEST_TIMEOUT_S = 20.0
_LANCE_RETRIES: Final = 1
#: The store's word for a request its policy does not allow, the one refusal that means the workbench was not granted
#: where it would write. Any other refusal (a signature or a token it does not take, a clock too far off) is about the
#: credentials, and says so with the store's code.
_NOT_ALLOWED: Final = "AccessDenied"
#: The property of a commit's transaction that says which of its export's batches the commit wrote.
_BATCH_KEY: Final = "workbench.export_batch"
_CODE: Final = re.compile(r"<Code>([A-Za-z]+)</Code>")


class ExportRefused(ForbiddenError):
    """The workbench was not granted where an export would write: refused by the deployment's declared grant before
    anything is written, or by the store itself."""


def not_granted(location: str, then: str) -> ExportRefused:
    """The one plain reason both refusals give: the location, then what to do."""
    return ExportRefused(f"The workbench may not write to {location}. {then}")


#: What a person reads of a store that did not do what it was asked. The address, its own words and its code are in the log.
NO_ANSWER: Final = "The object store did not answer."
NOT_KNOWN: Final = "The object store did not accept the workbench's identity. Ask whoever runs the workbench to look at it."
#: The store's words for a failure of its own and not of the request, which another try may get past.
_ITS_OWN: Final = frozenset({"InternalError", "ServiceUnavailable", "SlowDown", "RequestTimeout"})


def _unavailable(said: str, what: str) -> ServiceUnavailableError:
    """``said`` for the person, ``what`` happened for the log."""
    logger.warning("the object store: %s", what)
    return ServiceUnavailableError(said)


class StoreSettings(BaseModel):
    """Where the platform's store is and how the annotator is known to it."""

    model_config = ConfigDict(frozen=True)

    url: str
    sts_url: str | None = None
    region: str
    token_file: Path
    role_arn: str
    session_seconds: int


def session_policy(bucket: str, root: str) -> dict[str, Any]:
    """The session policy that narrows an exchanged session to one export's keys, ``<bucket>/<root>`` and below: list,
    read, write and delete them (Lance lists a table's ``_versions/`` and deletes nothing it did not write), nothing else."""
    return {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Effect": "Allow",
                "Action": ["s3:ListBucket"],
                "Resource": f"arn:aws:s3:::{bucket}",
                "Condition": {"StringLike": {"s3:prefix": [root, f"{root}/*"]}},
            },
            {
                "Effect": "Allow",
                "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
                "Resource": f"arn:aws:s3:::{bucket}/{root}/*",
            },
        ],
    }


class _Keys(BaseModel):
    model_config = ConfigDict(frozen=True)

    access_key_id: str
    secret_access_key: str
    session_token: str
    #: When to exchange again: half the session's life past its exchange, on this process's monotonic clock.
    renew_at: float


class ExportSession:
    """One export's session on the store: its keys, exchanged again at half their life, and what it writes with them.

    Every method blocks (botocore and Lance): call it off the event loop."""

    def __init__(self, store: StoreSettings, *, bucket: str, root: str, location: str, session: lance.Session) -> None:
        self._store = store
        #: The session its read-back opens on: one of the annotator's own the pod's memory budget counts
        #: (`AnnotatorSettings.reserved_memory`).
        self._session = session
        self._bucket = bucket
        self._root = root
        #: The target's location, which a refusal names.
        self._location = location
        self._keys: _Keys | None = None
        self._botocore = BotocoreSession()

    def _config(self, **extra: Any) -> Config:
        return Config(connect_timeout=_CONNECT_TIMEOUT_S, read_timeout=_REQUEST_TIMEOUT_S, retries={"max_attempts": 3, "mode": "standard"}, **extra)

    def keys(self) -> _Keys:
        """The session's keys, exchanged when there are none or they are past half their life.

        Raises:
            ExportRefused: The store refused the exchange.
            ServiceUnavailableError: The token could not be read, or the store did not answer.
        """
        if self._keys is not None and time.monotonic() < self._keys.renew_at:
            return self._keys
        try:
            token = self._store.token_file.read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise _unavailable(NOT_KNOWN, f"the annotator's token for it could not be read at {self._store.token_file}") from exc
        sts = self._botocore.create_client(
            "sts", region_name=self._store.region, endpoint_url=self._store.sts_url or self._store.url, config=self._config(signature_version=UNSIGNED)
        )
        started = time.monotonic()
        try:
            answer = sts.assume_role_with_web_identity(
                RoleArn=self._store.role_arn,
                RoleSessionName="workbench-export",
                WebIdentityToken=token,
                DurationSeconds=self._store.session_seconds,
                Policy=json.dumps(session_policy(self._bucket, self._root), separators=(",", ":")),
            )
        except ClientError as exc:
            raise self._refused(_code_of(exc), exchanging=True) from None
        except BotoCoreError:
            raise _unavailable(NO_ANSWER, f"its STS did not answer at {self._store.sts_url or self._store.url}") from None
        credentials = answer["Credentials"]
        self._keys = _Keys(
            access_key_id=credentials["AccessKeyId"],
            secret_access_key=credentials["SecretAccessKey"],
            session_token=credentials["SessionToken"],
            renew_at=started + self._store.session_seconds / 2,
        )
        return self._keys

    def storage_options(self) -> dict[str, str]:
        """Lance's storage options for the session: its keys, the store's address, path-style."""
        keys = self.keys()
        return {
            "aws_access_key_id": keys.access_key_id,
            "aws_secret_access_key": keys.secret_access_key,
            "aws_session_token": keys.session_token,
            "aws_endpoint": self._store.url,
            "aws_region": self._store.region,
            "allow_http": str(self._store.url.startswith("http://")).lower(),
            "virtual_hosted_style_request": "false",
            "connect_timeout": f"{_CONNECT_TIMEOUT_S}s",
            "timeout": f"{_REQUEST_TIMEOUT_S * 1000:.0f}ms",
            "client_max_retries": str(_LANCE_RETRIES),
        }

    def stands(self, uri: str) -> tuple[int, int | None] | None:
        """The table's latest version and the batch that version wrote (None where another writer made it), or None where
        there is no table at ``uri``.

        Raises:
            ExportRefused: The store refused the read.
        """
        try:
            dataset = lance.dataset(uri, storage_options=self.storage_options(), session=self._session)  # noqa: TID251 - the annotator's export store, no source's table
        except ValueError as exc:
            if "was not found" in str(exc):
                return None
            raise self._lance_error(exc) from None
        except OSError as exc:
            raise self._lance_error(exc) from None
        try:
            # What the commit itself says, kept in its transaction (`lance_docs` PROVENANCE § transaction properties).
            said = dataset.read_transaction(dataset.version)
            batch = (said.transaction_properties or {}).get(_BATCH_KEY) if said is not None else None
            return dataset.version, None if batch is None else int(batch)
        except (OSError, ValueError) as exc:
            raise self._lance_error(exc) from None

    def write(self, table: pa.Table, uri: str, *, batch: int) -> int:
        """Write ``table`` at ``uri`` as the export's batch ``batch``, counted from 0: the table's create, or an append,
        its commit naming the batch. Answers the version it committed.

        Raises:
            ExportRefused: The store refused the write.
        """
        try:
            written = lance.write_dataset(
                table,
                uri,
                mode="create" if batch == 0 else "append",
                storage_options=self.storage_options(),
                session=self._session,
                transaction_properties={_BATCH_KEY: str(batch)},
            )
        except (OSError, ValueError) as exc:
            raise self._lance_error(exc) from None
        return written.version

    def put(self, key: str, body: bytes, content_type: str) -> None:
        """Put one object at ``<bucket>/<key>``, which lies under the session's keys.

        Raises:
            ExportRefused: The store refused the write.
            ServiceUnavailableError: The store did not answer.
        """
        keys = self.keys()
        s3 = self._botocore.create_client(
            "s3",
            region_name=self._store.region,
            endpoint_url=self._store.url,
            aws_access_key_id=keys.access_key_id,
            aws_secret_access_key=keys.secret_access_key,
            aws_session_token=keys.session_token,
            config=self._config(s3={"addressing_style": "path"}),
        )
        try:
            s3.put_object(Bucket=self._bucket, Key=key, Body=body, ContentType=content_type)
        except ClientError as exc:
            raise self._refused(_code_of(exc)) from None
        except BotoCoreError:
            raise _unavailable(NO_ANSWER, f"it did not answer at {self._store.url}") from None

    def scrub(self, text: str) -> str:
        """``text`` with the session's keys and the token it was exchanged for blanked, so no error the store or Lance
        spells reaches a log, a record or an answer carrying them."""
        secrets = [self._store.token_file.read_text(encoding="utf-8").strip()] if self._store.token_file.exists() else []
        if self._keys is not None:
            secrets += [self._keys.access_key_id, self._keys.secret_access_key, self._keys.session_token]
        for secret in secrets:
            if secret:
                text = text.replace(secret, "[redacted]")
        return text

    def _refused(self, code: str, *, exchanging: bool = False) -> ExportRefused | ServiceUnavailableError:
        """The store's refusal: not granted for a write's ``AccessDenied``, no answer for a failure of its own, and the
        workbench's credentials refused for any other code, as for every refusal while ``exchanging`` them."""
        what = f"it refused {'the exchange' if exchanging else 'a request'} for {self._location} ({code or 'no code'})"
        if code == _NOT_ALLOWED and not exchanging:
            logger.warning("the object store: %s; the platform's grant and this deployment's must agree", what)
            return not_granted(self._location, "Ask whoever runs the object store to allow it.")
        return _unavailable(NO_ANSWER if code in _ITS_OWN else NOT_KNOWN, what)

    def _lance_error(self, exc: Exception) -> ExportRefused | ServiceUnavailableError:
        """Lance's error as the export's: the store's refusal by its code, any other the store not answering, scrubbed.

        Lance (pylance 15.0.0) carries the store's answer in its message, ``... 403 Forbidden: ...<Code>AccessDenied</Code>``:
        an ``OSError`` from a write, a ``ValueError`` from opening a table whose listing was refused (measured against RustFS
        1.0.3, 2026-12-03)."""
        text = str(exc)
        if (code := _CODE.search(text)) is not None:
            return self._refused(code.group(1))
        return _unavailable(NO_ANSWER, f"a request for {self._location} did not end: {self.scrub(text)[:500]}")


def _code_of(exc: ClientError) -> str:
    return str(exc.response.get("Error", {}).get("Code", ""))
