"""What a source declaration may carry: an allow-list, the one list the services and the chart both enforce.

A declaration lives in git, so it carries no credential: a store is reached on the catalog's vend (a lakehouse) or the
workload's own identity, and a credential that must be a file is a file mounted under :data:`MOUNT_ROOT`, named by
path. So a key is accepted only when it is on the list below for its place, and anything else is refused by name: a
deny-list of credential-looking words misses spellings (``account_key``, ``service_account_key``, ``header.Cookie``)
and refuses harmless ones (``aws_role_session_name``).

The storage keys are the object-store options `lance_docs/lance/guide/object_store.md` documents that name no secret:
the general ones (timeouts, retries, connections, ``allow_http``), S3's region, endpoint, addressing, encryption choice,
who pays and ``aws_provider_scheme``, Azure's account and tenant names and endpoint, the other stores' endpoints and
regions, a repository's revision, whether a public store is read unsigned, and the keys whose value is a PATH to a mounted
credential file (Google's service account file, Azure's federated token file, the AWS web-identity token file). ``allow_invalid_certificates`` and the
proxy options are left out: one turns TLS off, the other routes every read through a host the declaration picks.

The namespace properties are the configuration properties the directory and REST implementations' pages document
(`lance_docs/ns_catalog/namespace/supported-catalogs/lance-dir.md` and `lance-rest.md`) but their ``headers.*`` and
``storage.*`` prefixes: a header is how a REST catalog is sent a credential, and storage options are declared once, in
``storage``. An implementation not listed takes no property, so a source of it cannot be declared until its keys are.

``python -m workbench.source_keys`` prints the list as JSON; the chart validates a release's ``sources`` against the
copy in ``chart/files/source-keys.json``, and ``make chart-check`` fails when the two differ.
"""

from __future__ import annotations

import json
import posixpath
import re
from typing import Final
from urllib.parse import urlsplit


#: Where a credential file a storage option names must be mounted.
MOUNT_ROOT: Final = "/var/run/secrets/"

STORAGE_KEYS: Final = frozenset(
    {
        # General (object_store.md § General Configuration).
        "allow_http",
        "block_size",
        "download_retry_count",
        "connect_timeout",
        "read_timeout",
        "timeout",
        "http1_only",
        "pool_idle_timeout",
        "pool_max_idle_per_host",
        "user_agent",
        "client_max_retries",
        "client_retry_timeout",
        "scheduler_error_mode",
        # S3 (§ S3 Configuration, § Credential provider selection).
        "aws_region",
        "region",
        "aws_endpoint",
        "aws_endpoint_url",
        "endpoint",
        "aws_virtual_hosted_style_request",
        "virtual_hosted_style_request",
        "aws_s3_express",
        "s3_express",
        "aws_server_side_encryption",
        "server_side_encryption",
        "aws_sse_kms_key_id",
        "sse_kms_key_id",
        "aws_sse_bucket_key_enabled",
        "aws_provider_scheme",
        "aws_request_payer",
        "aws_skip_signature",
        "skip_signature",
        # Web identity: object_store.md names these as environment variables alone; pylance spells each as an option too
        # (measured 2026-11-16 on 13.0.0 and 2026-12-03 on 15.0.0), none a secret.
        "aws_role_arn",
        "aws_role_session_name",
        # Google Cloud Storage (§ Google Cloud Storage Configuration).
        "google_skip_signature",
        # Azure (§ Azure Blob Storage Configuration): names, never keys, tokens or signatures.
        "azure_storage_account_name",
        "account_name",
        "azure_endpoint",
        "azure_storage_endpoint",
        "azure_skip_signature",
        "azure_client_id",
        "client_id",
        "azure_tenant_id",
        "tenant_id",
        "azure_use_fabric_endpoint",
        "use_fabric_endpoint",
        "azure_disable_tagging",
        "disable_tagging",
        # The other stores Lance reads (§ AliCloud Object Storage Service, § Volcengine TOS, § Tencent Cloud COS, § Hugging
        # Face Configuration): where they are, and which revision of a repository is read.
        "oss_endpoint",
        "oss_region",
        "tos_endpoint",
        "tos_region",
        "cos_endpoint",
        "cos_region",
        "hf_revision",
    }
)

#: The spellings that say an S3 store is read with no credential.
_UNSIGNED_S3: Final = ("aws_skip_signature", "skip_signature")
#: The option that names the one provider a store's credential is asked of.
_PROVIDER: Final = "aws_provider_scheme"
#: What Lance reads as yes in an option (`object_store`'s parse of a boolean).
_YES: Final = frozenset({"1", "true", "on", "yes", "y"})

#: Storage keys whose value is the path of a mounted credential file, accepted only under :data:`MOUNT_ROOT`.
MOUNTED_FILE_KEYS: Final = frozenset(
    {
        "google_service_account",
        "service_account",
        "google_application_credentials",
        "application_credentials",
        "azure_federated_token_file",
        "federated_token_file",
        "aws_web_identity_token_file",
    }
)

#: The configuration properties of each lance-namespace implementation a source may name, with no credential among them.
NAMESPACE_PROPERTIES: Final = {
    "dir": frozenset({"root", "manifest_enabled", "dir_listing_enabled"}),
    "rest": frozenset({"uri", "delimiter"}),
}

#: The keys of one entry of a source's ``media``: a location its tables name, and where what lies under it is read.
MEDIA_KEYS: Final = frozenset({"prefix", "location"})

#: A per-base storage key (object_store.md § Per-Base Configuration): ``base_<id>.<key>`` is held to ``<key>``'s rule.
_PER_BASE: Final = re.compile(r"^base_\d+\.(.+)$")


def check_storage(options: dict[str, str]) -> dict[str, str]:
    """``options`` when every key is an allowed storage option and every file it names is under :data:`MOUNT_ROOT`.

    Raises:
        ValueError: A key is not on the list, or a credential file lies outside the mount root.
    """
    for key, value in options.items():
        base = _PER_BASE.match(key)
        name = base.group(1) if base else key
        if name in MOUNTED_FILE_KEYS:
            if not value.startswith(MOUNT_ROOT) or "/../" in f"{value}/":
                raise ValueError(f"storage option {key!r} names a credential file outside {MOUNT_ROOT}: mount it there")
        elif name not in STORAGE_KEYS:
            raise ValueError(f"storage option {key!r} is not one a source may declare (no credential is declared; see workbench.source_keys)")
    return options


def without_a_credential(options: dict[str, str]) -> dict[str, str]:
    """``options``, naming a credential provider where they say an S3 store, the source's own or one base's, is read unsigned
    and name none.

    Lance builds its credential chain before it reads that no request is signed, and the chain's last link asks the
    machine's metadata service, which off AWS never answers: measured 2026-12-26 on pylance 15.0.0 against a store on the
    loopback, every open waited 1.0 s for it, on a pod with no other credential, and 55 ms in all with the chain pinned
    to one provider; a base read unsigned waits the same second. The container's provider is asked nothing then, on a pod
    with a container or web identity too, and no request is signed. Named here for the one source: a process told not to
    ask the metadata service (``AWS_EC2_METADATA_DISABLED``) would refuse the sources that are read as the machine.

    A base takes each option it does not name from the source's, so a provider the source names is every base's, and none
    is named for an unsigned source with a base that is signed.
    """
    if _PROVIDER in options:
        return options
    unsigned: dict[str, bool] = {}
    for key, value in options.items():
        base, name = (key[: key.index(".") + 1], key.partition(".")[2]) if _PER_BASE.match(key) else ("", key)
        if name in _UNSIGNED_S3:
            unsigned[base] = value.lower() in _YES
    if unsigned.get("") and all(unsigned.values()):
        return {**options, _PROVIDER: "ecs"}
    return {**{f"{base}{_PROVIDER}": "ecs" for base, said in unsigned.items() if base and said}, **options}


def check_properties(impl: str, properties: dict[str, str]) -> dict[str, str]:
    """``properties`` when the implementation is listed and every key is one of its non-secret properties.

    Raises:
        ValueError: The implementation takes no declared property, or a key is not on its list.
    """
    allowed = NAMESPACE_PROPERTIES.get(impl)
    if allowed is None:
        raise ValueError(f"implementation {impl!r} has no declared properties a source may name: one of {sorted(NAMESPACE_PROPERTIES)}")
    for key, value in properties.items():
        if key not in allowed:
            raise ValueError(f"property {key!r} is not one an {impl!r} source may declare (allowed: {sorted(allowed)})")
        if key in ("uri", "root"):
            check_location(value)
    return properties


def check_location(location: str) -> str:
    """``location`` when it carries no userinfo, query or fragment: a credential travels in none of them.

    Raises:
        ValueError: The location carries one.
    """
    parts = urlsplit(location)
    if parts.username or parts.password or "@" in parts.netloc:
        raise ValueError(f"location {location!r} carries a user or password: a source declares no credential")
    if parts.query or parts.fragment:
        raise ValueError(f"location {location!r} carries a query or fragment, as a pre-signed URL does: a source declares no credential")
    return location


def check_media_location(location: str, *, local: bool) -> str:
    """``location`` when it is absolute (a path from ``/`` or a URI with its scheme), spelled in its normal form (no ``.``
    or ``..`` segment, no doubled or trailing ``/``), carries no credential (:func:`check_location`), and, when ``local``,
    names a local path (a ``/`` path or a ``file:///`` URI).

    Raises:
        ValueError: It is relative, walks up, is not normalised, carries a credential, or is not local where it must be.
    """
    check_location(location)
    if "://" in location:
        scheme, rest = location.split("://", 1)
        authority, slash, tail = rest.partition("/")
        path = slash + tail
    else:
        scheme, authority, path = "", "", location
    if not scheme and not path.startswith("/"):
        raise ValueError(f"media location {location!r} is not absolute: write a path from / or a URI with its scheme")
    if ".." in path.split("/"):
        raise ValueError(f"media location {location!r} walks up a directory (..)")
    if path not in ("", "/") and ("//" in path or posixpath.normpath(path) != path):
        raise ValueError(f"media location {location!r} is not normalised: write its path as {posixpath.normpath(path)!r}")
    if local and (scheme not in ("", "file") or authority):
        raise ValueError(f"media location {location!r} is not a local path: a source's media is moved to a path from / (or file:///)")
    return location


#: Where credentials are projected into a pod: every secret the chart mounts lies under :data:`MOUNT_ROOT`, the kubelet
#: projects a ServiceAccount's token at ``/var/run/secrets/kubernetes.io``, and ``/var/run`` is a link to ``/run`` on
#: the images' Debian base, so both spellings are named.
CREDENTIAL_ROOTS: Final = ("/run/secrets", MOUNT_ROOT.rstrip("/"))


def check_media_reach(location: str) -> str:
    """``location`` when reading media under it reaches no credential: it is not the filesystem's root, and is neither at,
    under nor above a place credentials are projected (:data:`CREDENTIAL_ROOTS`).

    Raises:
        ValueError: It is ``/``, or holds or lies within a credential mount.
    """
    path = location.removeprefix("file://") if location.startswith("file:///") else location
    if not path.startswith("/"):
        return location
    if path == "/":
        raise ValueError(f"media location {location!r} is the filesystem's root: name the directory the media lies in")
    for root in CREDENTIAL_ROOTS:
        if path == root or path.startswith(root + "/") or root.startswith(path + "/"):
            raise ValueError(f"media location {location!r} reaches {root}, where credentials are mounted")
    return location


def listing() -> dict[str, object]:
    """The allow-list as the chart reads it."""
    return {
        "credentialRoots": list(CREDENTIAL_ROOTS),
        "media": sorted(MEDIA_KEYS),
        "mountRoot": MOUNT_ROOT,
        "storage": sorted(STORAGE_KEYS),
        "mountedFiles": sorted(MOUNTED_FILE_KEYS),
        "namespaceProperties": {impl: sorted(keys) for impl, keys in sorted(NAMESPACE_PROPERTIES.items())},
    }


if __name__ == "__main__":  # pragma: no cover - `make chart-check` compares this to the chart's copy
    print(json.dumps(listing(), indent=2, sort_keys=True))
