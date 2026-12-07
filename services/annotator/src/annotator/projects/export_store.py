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

#: The bounds on every call to the store's STS and S3 APIs: botocore's defaults carry no connect or read timeout.
_CONNECT_TIMEOUT_S: Final = 5
_READ_TIMEOUT_S: Final = 60
#: The store's word for a request its policy does not allow, the one refusal that means the workbench was not granted
#: where it would write. Any other refusal (a signature or a token it does not take, a clock too far off) is about the
#: credentials, and says so with the store's code.
_NOT_ALLOWED: Final = "AccessDenied"
_CODE: Final = re.compile(r"<Code>([A-Za-z]+)</Code>")


class ExportRefused(ForbiddenError):
    """The workbench was not granted where an export would write: refused by the deployment's declared grant before
    anything is written, or by the store itself."""


def not_granted(location: str, why: str) -> ExportRefused:
    """The one plain reason both refusals give: the location, then why."""
    return ExportRefused(f"the workbench was not granted {location}: {why}")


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
        #: (`AnnotatorSettings.own_session_count`).
        self._session = session
        self._bucket = bucket
        self._root = root
        #: The target's location, which a refusal names.
        self._location = location
        self._keys: _Keys | None = None
        self._botocore = BotocoreSession()

    def _config(self, **extra: Any) -> Config:
        return Config(connect_timeout=_CONNECT_TIMEOUT_S, read_timeout=_READ_TIMEOUT_S, retries={"max_attempts": 3, "mode": "standard"}, **extra)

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
            raise ServiceUnavailableError(f"the annotator's token for the object store could not be read at {self._store.token_file}") from exc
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
            raise ServiceUnavailableError(
                f"the object store's STS refused the workbench's identity for {self._location} ({_code_of(exc) or 'no code'})"
            ) from None
        except BotoCoreError:
            raise ServiceUnavailableError(f"the object store's STS did not answer at {self._store.sts_url or self._store.url}") from None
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
        }

    def table_rows(self, uri: str) -> tuple[int, int] | None:
        """The table's latest version and how many rows it holds, or None where there is no table at ``uri``.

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
            return dataset.version, dataset.count_rows()
        except (OSError, ValueError) as exc:
            raise self._lance_error(exc) from None

    def write(self, table: pa.Table, uri: str, *, create: bool) -> int:
        """Write ``table`` at ``uri``: the table's create, or an append. Answers the version it committed.

        Raises:
            ExportRefused: The store refused the write.
        """
        try:
            written = lance.write_dataset(table, uri, mode="create" if create else "append", storage_options=self.storage_options(), session=self._session)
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
            raise self._refused(_code_of(exc), "the store refused the write") from None
        except BotoCoreError:
            raise ServiceUnavailableError(f"the object store did not answer at {self._store.url}") from None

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

    def _refused(self, code: str, what: str) -> ExportRefused | ServiceUnavailableError:
        """The store's refusal: not granted for ``AccessDenied``, its credentials refused for any other code."""
        if code == _NOT_ALLOWED:
            return not_granted(self._location, f"{what} ({code}); the platform's grant and this deployment's must agree")
        return ServiceUnavailableError(f"the object store refused the workbench's credentials for {self._location} ({code or 'no code'})")

    def _lance_error(self, exc: Exception) -> ExportRefused | ServiceUnavailableError:
        """Lance's error as the export's: the store's refusal by its code, any other the store not answering, scrubbed.

        Lance (pylance 15.0.0) carries the store's answer in its message, ``... 403 Forbidden: ...<Code>AccessDenied</Code>``:
        an ``OSError`` from a write, a ``ValueError`` from opening a table whose listing was refused (measured against RustFS
        1.0.3, 2026-12-03)."""
        text = str(exc)
        if (code := _CODE.search(text)) is not None:
            return self._refused(code.group(1), "the store refused the write")
        return ServiceUnavailableError(f"the object store did not answer for {self._location}: {self.scrub(text)[:500]}")


def _code_of(exc: ClientError) -> str:
    return str(exc.response.get("Error", {}).get("Code", ""))
