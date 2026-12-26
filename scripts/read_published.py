"""Read a table the workbench published, with stock pylance, as a person signed in at the lakehouse's identity provider.

    python -m scripts.read_published --catalog <the catalog's REST door> --table <warehouse>$<namespace>$<table> \\
        --issuer <issuer> [--client-id workbench-reader] [--port 8765] [--audience-scope <scope>] [--version <n>] \\
        [--out <file.parquet>] [--no-browser]

What a pipeline needs to train on a publish, and nothing of the workbench: the published table's columns are
`docs/PUBLISHED-LABELS.md`. The script

1. signs the person in by the authorization code grant with PKCE (S256) on a public client, redirected to a loopback
   address this process listens on (``http://127.0.0.1:<port>/callback``, which the client registers; the development
   Dex serves no device grant, its PKCE enforcement leaving the device flow nothing to complete). It asks for the
   lakehouse's audience (Dex's ``audience:server:client_id:<audience>``), so the id token it is given is one the
   lakehouse takes as the person, and reads only what the person's own grants let them;
2. connects to the catalog with ``lance_namespace.connect("rest", ...)``, the token as its ``Authorization`` header;
3. opens the table with ``lance.dataset(namespace_client=..., table_id=...)``, on the storage credential the catalog
   vends the person, and says whether it is whole: a publish written in several batches commits one version a batch,
   and the table holds the whole publish once it holds ``annotation.row_count`` rows (its schema's metadata).

**Where the store is reached.** pylance merges a caller's ``storage_options`` under the ones DescribeTable vends, the
vended taking precedence (pylance 13.0.0 ``lance/__init__.py``, ``dataset``: "Namespace options take precedence"), and
renews them from the catalog as they lapse; Sjöbod vends the store's endpoint in them (its ``LANCE_S3_VENDED_ENDPOINT``).
So the endpoint a reader reaches is the one the catalog vends, whatever it passes, and this script offers no override:
one would be dropped without a word. On the development estate the catalog vends the store's NodePort on the node's own
address (Sjöbod's ``DEV_VENDED_ENDPOINT``, ``http://<node InternalIP>:30900``): a reader runs on the node's host, or on a
machine that routes to that address. A ``kubectl port-forward`` to the store on a laptop's loopback is not reached,
since the vended address replaces it.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import secrets
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Final
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import lance
import lance_namespace
from pydantic import BaseModel


#: The public client a reader signs in through, as the development Dex declares it (`deploy/dex-client.yaml`).
DEFAULT_CLIENT: Final = "workbench-reader"
#: The loopback port the client's redirect names.
DEFAULT_PORT: Final = 8765
#: The scopes the lakehouse requires of a person's token from the development Dex: `federated:id`, so the token names
#: the connector the person signed in through (the lakehouse names a person `<connector>~<user id>` and refuses a Dex
#: token without it), and the lakehouse's audience as Dex's cross-client scope names it.
DEFAULT_AUDIENCE_SCOPE: Final = "federated:id audience:server:client_id:sjobod-lakehouse"
#: How long the person has to sign in before the script gives up.
SIGN_IN_SECONDS: Final = 300
#: The schema-metadata key naming how many rows the whole publish holds (`annotator.projects.publish.table_metadata`).
ROW_COUNT_KEY: Final = b"annotation.row_count"


class SignInError(RuntimeError):
    """The sign-in did not give a token."""


class Answer(BaseModel):
    """What the provider's redirect carried back to the loopback."""

    code: str | None = None
    state: str | None = None
    error: str | None = None


def _pkce() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


def _wait_for_redirect(port: int) -> tuple[HTTPServer, list[Answer], threading.Event]:
    """Listen on the loopback for the provider's redirect; the answer lands in the list and sets the event."""
    answers: list[Answer] = []
    arrived = threading.Event()

    class _Callback(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            url = urlsplit(self.path)
            if url.path != "/callback":
                self.send_response(404)
                self.end_headers()
                return
            query = {k: v[0] for k, v in parse_qs(url.query).items()}
            answers.append(Answer(code=query.get("code"), state=query.get("state"), error=query.get("error")))
            body = b"Signed in. You may close this tab and return to the terminal.\n"
            self.send_response(200)
            self.send_header("content-type", "text/plain; charset=utf-8")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            arrived.set()

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - the stdlib's parameter name
            del format, args

    server = HTTPServer(("127.0.0.1", port), _Callback)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, answers, arrived


def sign_in(issuer: str, *, client_id: str, port: int, audience_scope: str, open_browser: bool) -> str:
    """The person's id token, by the authorization code grant with PKCE on a loopback redirect.

    Raises:
        SignInError: The provider refused, the redirect carried another state, or the person did not sign in in time.
    """
    with httpx.Client(timeout=30, follow_redirects=False) as http:
        discovery = http.get(f"{issuer.rstrip('/')}/.well-known/openid-configuration").raise_for_status().json()
        verifier, challenge = _pkce()
        state = secrets.token_urlsafe(24)
        redirect = f"http://127.0.0.1:{port}/callback"
        query = {
            "client_id": client_id,
            "response_type": "code",
            "redirect_uri": redirect,
            "scope": f"openid profile email {audience_scope}",
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        server, answers, arrived = _wait_for_redirect(port)
        try:
            address = f"{discovery['authorization_endpoint']}?{urlencode(query)}"
            print(f"Sign in at: {address}", file=sys.stderr, flush=True)
            if open_browser:
                webbrowser.open(address)
            if not arrived.wait(SIGN_IN_SECONDS):
                raise SignInError(f"no sign-in reached {redirect} within {SIGN_IN_SECONDS} s")
        finally:
            server.shutdown()
            server.server_close()
        answer = answers[0]
        if answer.error or not answer.code:
            raise SignInError(f"the provider refused the sign-in: {answer.error or 'no code'}")
        if answer.state != state:
            raise SignInError("the redirect carried another sign-in's state; nothing was taken from it")
        form = {"grant_type": "authorization_code", "code": answer.code, "redirect_uri": redirect, "client_id": client_id, "code_verifier": verifier}
        issued = http.post(discovery["token_endpoint"], data=form)
        if issued.status_code != 200:
            raise SignInError(f"the provider refused the code: {issued.status_code} {issued.text[:300]}")
        token = issued.json().get("id_token")
        if not token:
            raise SignInError("the provider answered no id token")
        return str(token)


class Read(BaseModel):
    """What was read of a published table."""

    table: str
    version: int
    rows: int
    #: How many rows the whole publish holds, from the table's schema; None for a table no publish stamped.
    expected: int | None

    @property
    def whole(self) -> bool:
        return self.expected is not None and self.rows == self.expected


def read_table(catalog: str, table: str, *, token: str | None, version: int | None = None) -> tuple[Read, lance.LanceDataset]:
    """Open ``table`` through the catalog with stock pylance, as the bearer of ``token``."""
    properties = {"uri": catalog} | ({"header.Authorization": f"Bearer {token}"} if token else {})
    namespace = lance_namespace.connect("rest", properties)
    dataset = lance.dataset(namespace_client=namespace, table_id=table.split("$"), version=version)
    expected = (dataset.schema.metadata or {}).get(ROW_COUNT_KEY)
    read = Read(table=table, version=dataset.version, rows=dataset.count_rows(), expected=int(expected) if expected is not None else None)
    return read, dataset


def main(argv: list[str] | None = None) -> int:
    """Sign in, read the table, say whether it is whole, and write it to ``--out`` when asked."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("--catalog", required=True, help="the catalog's REST door, e.g. http://localhost:8080/api/catalog")
    parser.add_argument("--table", required=True, help="the published table, <warehouse>$<namespace>$<table>")
    parser.add_argument("--issuer", help="the identity provider; omitted, the catalog is asked with no token (a stand-in)")
    parser.add_argument("--client-id", default=DEFAULT_CLIENT)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="the loopback port the client's redirect names")
    parser.add_argument("--audience-scope", default=DEFAULT_AUDIENCE_SCOPE)
    parser.add_argument("--version", type=int, help="a version to read; omitted, the latest")
    parser.add_argument("--out", help="write the rows to this Parquet file")
    parser.add_argument("--no-browser", action="store_true", help="print the sign-in address only")
    args = parser.parse_args(argv)

    token = None
    if args.issuer:
        try:
            token = sign_in(args.issuer, client_id=args.client_id, port=args.port, audience_scope=args.audience_scope, open_browser=not args.no_browser)
        except SignInError as exc:
            print(f"sign-in failed: {exc}", file=sys.stderr)
            return 2
    read, dataset = read_table(args.catalog, args.table, token=token, version=args.version)
    if read.expected is None:
        state = "no publish stamped how many rows make it whole"
    elif read.whole:
        state = "whole"
    else:
        state = f"partial: {read.rows} of {read.expected} rows, a publish still being written"
    print(f"{read.table} version {read.version}: {read.rows} rows ({state})")
    if args.out:
        import pyarrow.parquet as pq

        pq.write_table(dataset.to_table(), args.out)
        print(f"wrote {args.out}")
    return 0 if read.expected is None or read.whole else 3


if __name__ == "__main__":
    sys.exit(main())
