"""A real-socket OIDC provider and a browser's DPoP key, for the offline suites that sign a person in.

`Provider` serves discovery, its key set and a token endpoint on a loopback port, so the services' own verifier and
token client reach it over HTTP as they reach a real provider, in one of two shapes:

- `keycloak`: it advertises DPoP, and its token endpoint holds the RFC 8693 request to the rules a provider applies: the
  grant type, a subject token it issued and can verify, its type, the audience asked for, and the confidential client's
  authentication.
- `dex`: as Dex v2.46.1 behaves (the development cluster's Dex, its discovery read 2026-11-16): no DPoP in discovery, and
  the token-exchange grant advertised but refused for one of its own tokens (Dex exchanges only an upstream connector's).

Each request it answered is kept in `requests`. Both shapes also sign a person in by the authorization code grant with
PKCE (S256) on a public client (:data:`READER_CLIENT_ID`), redirecting to its registered loopback address
(``reader_redirect``) with no form to fill: the person is :data:`READER_SUBJECT`, and a request asking for the
lakehouse's audience scope is answered with an id token naming that audience, as Dex's audience client answers a client
it trusts.

`BrowserKey` is the key a browser binds its token to (RFC 9449): its thumbprint goes in the token's `cnf.jkt`, and it
signs one proof per request.

`ServiceAccountIssuer` is a cluster's ServiceAccount token issuer as k3s serves it (read on the development cluster
2026-12-01): tokens whose `iss` is the cluster's issuer, `sub` `system:serviceaccount:<ns>:<sa>`, and an `aud` the pod's
projection names, which it writes to a file as the kubelet does; discovery and the key set on a loopback port, answered
only to a bearer it signed for the API server's own audience (k3s answers 401 to anyone else). It verifies a token as
Sjöbod's doors do (`lakehouse.governed.machine_identity` at Sjöbod `17734e3b9`): signature, issuer, one audience, expiry,
and a lifetime no longer than the door admits, naming the principal `kubernetes~<sub>`.
"""

from __future__ import annotations

import base64
import hashlib
import json
import threading
import time
import uuid
from collections.abc import Collection, Mapping
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Final, Literal
from urllib.parse import parse_qs

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from joserfc import jws
from joserfc.jwk import ECKey
from jwt.algorithms import RSAAlgorithm

from workbench.governed.token_exchange import LakehouseTokens


TOKEN_EXCHANGE: Final = "urn:ietf:params:oauth:grant-type:token-exchange"
ACCESS_TOKEN: Final = "urn:ietf:params:oauth:token-type:access_token"
WORKBENCH_AUDIENCE: Final = "workbench"
LAKEHOUSE_AUDIENCE: Final = "lakehouse"
CLIENT_ID: Final = "workbench-exchange"
CLIENT_SECRET: Final = "client-secret-for-tests"
IDP_ID: Final = "keycloak"
#: The public client a person signs in through with PKCE, and the person it signs in.
READER_CLIENT_ID: Final = "workbench-reader"
READER_SUBJECT: Final = "the-reader"
#: Dex's cross-client scope for the lakehouse's audience, which the dev Dex's audience client issues to a trusted client.
LAKEHOUSE_AUDIENCE_SCOPE: Final = f"audience:server:client_id:{LAKEHOUSE_AUDIENCE}"


def remember_verified(tokens: LakehouseTokens, subject: str, token: str) -> None:
    """Keep ``token`` as ``subject``'s subject token for an exchange, as the door does once it verified the token."""
    tokens.remember(subject, token, float(jwt.decode(token, options={"verify_signature": False})["exp"]))


class BrowserKey:
    """An EC P-256 key a browser holds, and the proofs it signs with it."""

    def __init__(self) -> None:
        self._key = ECKey.generate_key("P-256")

    @property
    def jkt(self) -> str:
        return self._key.thumbprint()

    def proof(self, method: str, url: str, access_token: str | None, *, header: Mapping[str, Any] | None = None, **claims: Any) -> str:
        """One proof for ``method`` and ``url``, carrying ``ath`` for ``access_token``; ``header`` and ``claims`` override."""
        body: dict[str, Any] = {"jti": uuid.uuid4().hex, "htm": method, "htu": url, "iat": int(time.time())}
        if access_token is not None:
            body["ath"] = base64.urlsafe_b64encode(hashlib.sha256(access_token.encode()).digest()).rstrip(b"=").decode()
        body.update(claims)
        head = {"typ": "dpop+jwt", "alg": "ES256", "jwk": self._key.as_dict(private=False)} | dict(header or {})
        return jws.serialize_compact(head, json.dumps({k: v for k, v in body.items() if v is not None}).encode(), self._key, algorithms=[str(head["alg"])])


#: The issuer a cluster's ServiceAccount tokens name (k3s's default), and the API server's own audience.
CLUSTER_ISSUER: Final = "https://kubernetes.default.svc.cluster.local"
API_AUDIENCE: Final = CLUSTER_ISSUER
#: The audience Sjöbod's catalog verifies a ServiceAccount token for (`SJOBOD_SA_AUDIENCE`), and the longest lifetime it
#: admits one minted with (`SJOBOD_SA_MAX_TOKEN_SECONDS`), as the dev estate runs it.
LAKEHOUSE_SA_AUDIENCE: Final = "sjobod-catalog"
LAKEHOUSE_SA_MAX_SECONDS: Final = 3600
#: What a projected token lives for in the chart's pods.
PROJECTED_SECONDS: Final = 600


class ServiceAccountRefusedError(Exception):
    """A bearer a ServiceAccount door refuses; its message says why."""


class ServiceAccountIssuer:
    """A cluster's ServiceAccount token issuer on a loopback port; see the module docstring."""

    def __init__(self) -> None:
        self._key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self._kid = uuid.uuid4().hex[:8]
        self.issuer = CLUSTER_ISSUER
        #: The bearer each document request carried, in order (``""`` for none).
        self.fetches: list[tuple[str, str]] = []
        issuer = self

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                del format, args

            def _answer(self, status: int, body: dict[str, Any]) -> None:
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self) -> None:
                bearer = (self.headers.get("authorization") or "").removeprefix("Bearer ")
                issuer.fetches.append((self.path, bearer))
                try:
                    issuer.verify(bearer, audience=API_AUDIENCE, max_lifetime=86_400)
                except ServiceAccountRefusedError:
                    self._answer(401, {"kind": "Status", "status": "Failure", "reason": "Unauthorized", "code": 401})
                    return
                if self.path == "/.well-known/openid-configuration":
                    self._answer(
                        200,
                        {
                            "issuer": issuer.issuer,
                            "jwks_uri": f"{issuer.address}/openid/v1/jwks",
                            "response_types_supported": ["id_token"],
                            "subject_types_supported": ["public"],
                            "id_token_signing_alg_values_supported": ["RS256"],
                        },
                    )
                elif self.path == "/openid/v1/jwks":
                    public = RSAAlgorithm.to_jwk(issuer._key.public_key(), as_dict=True)
                    self._answer(200, {"keys": [public | {"kid": issuer._kid, "use": "sig", "alg": "RS256"}]})
                else:
                    self._answer(404, {})

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.address = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def mint(self, account: str, *, audience: str, lifetime: int = PROJECTED_SECONDS, namespace: str = "workbench") -> str:
        """A token for the ServiceAccount ``namespace``/``account`` at ``audience``, as a projection names it."""
        now = int(time.time())
        body = {
            "iss": self.issuer,
            "sub": f"system:serviceaccount:{namespace}:{account}",
            "aud": [audience],
            "iat": now,
            "nbf": now,
            "exp": now + lifetime,
            "kubernetes.io": {"namespace": namespace, "serviceaccount": {"name": account}},
        }
        return jwt.encode(body, self._key, algorithm="RS256", headers={"kid": self._kid})

    def public_pem(self) -> str:
        """The key the issuer signs with, as a store that checks its tokens offline is given it (PEM)."""
        return self._key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode()

    def project(self, path: Path, account: str, *, audience: str, lifetime: int = PROJECTED_SECONDS, namespace: str = "workbench") -> Path:
        """Write a fresh token to ``path``, as the kubelet writes (and rewrites) a projected token's file."""
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(self.mint(account, audience=audience, lifetime=lifetime, namespace=namespace), encoding="utf-8")
        return path

    def verify(self, token: str, *, audience: str, max_lifetime: int = LAKEHOUSE_SA_MAX_SECONDS) -> str:
        """The principal ``token`` proves at a door verifying for ``audience``.

        Raises:
            ServiceAccountRefusedError: the token is not this issuer's, not for ``audience``, expired, minted for longer
                than ``max_lifetime``, or names no ServiceAccount.
        """
        try:
            claims = jwt.decode(
                token, self._key.public_key(), algorithms=["RS256"], audience=audience, issuer=self.issuer, options={"require": ["exp", "iat", "sub"]}
            )
        except jwt.PyJWTError as exc:
            raise ServiceAccountRefusedError(str(exc)) from exc
        if claims["exp"] - claims["iat"] > max_lifetime:
            raise ServiceAccountRefusedError(f"minted for {claims['exp'] - claims['iat']} s, past {max_lifetime} s")
        namespace, _, name = str(claims["sub"]).removeprefix("system:serviceaccount:").partition(":")
        if not str(claims["sub"]).startswith("system:serviceaccount:") or not namespace or not name:
            raise ServiceAccountRefusedError(f"{claims['sub']!r} names no ServiceAccount")
        return f"kubernetes~{claims['sub']}"

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class Provider:
    """The OIDC provider on a loopback port; see the module docstring."""

    def __init__(self, shape: Literal["keycloak", "dex"] = "keycloak", *, public_issuer: str | None = None) -> None:
        """``public_issuer``: the issuer its documents and tokens name, where it is reached at another address (the
        loopback one, `address`), as a provider behind a public hostname is reached in-cluster."""
        self.shape = shape
        self._key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self._kid = uuid.uuid4().hex[:8]
        self.requests: list[dict[str, str]] = []
        #: The paths of the documents it was asked for: discovery and its key set.
        self.fetches: list[str] = []
        self.refuse_exchange = False
        #: The loopback address the reader client is registered to be redirected to.
        self.reader_redirect = ""
        self._codes: dict[str, dict[str, str]] = {}
        provider = self

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                del format, args

            def _answer(self, status: int, body: dict[str, Any]) -> None:
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self) -> None:
                provider.fetches.append(self.path)
                if self.path.startswith("/auth?"):
                    status, location = provider._authorize({k: v[0] for k, v in parse_qs(self.path.partition("?")[2]).items()})
                    self.send_response(status)
                    if location:
                        self.send_header("location", location)
                    self.send_header("content-length", "0")
                    self.end_headers()
                elif self.path == "/.well-known/openid-configuration":
                    self._answer(
                        200,
                        {
                            "issuer": provider.issuer,
                            "jwks_uri": f"{provider.issuer}/jwks",
                            "token_endpoint": f"{provider.issuer}/token",
                            "authorization_endpoint": f"{provider.issuer}/auth",
                            "id_token_signing_alg_values_supported": ["RS256"],
                            "grant_types_supported": ["authorization_code", "refresh_token", TOKEN_EXCHANGE],
                        }
                        | ({"dpop_signing_alg_values_supported": ["ES256"]} if provider.shape == "keycloak" else {}),
                    )
                elif self.path == "/jwks":
                    public = RSAAlgorithm.to_jwk(provider._key.public_key(), as_dict=True)
                    self._answer(200, {"keys": [public | {"kid": provider._kid, "use": "sig", "alg": "RS256"}]})
                else:
                    self._answer(404, {})

            def do_POST(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                form = {k: v[0] for k, v in parse_qs(self.rfile.read(length).decode()).items()}
                provider.requests.append(form | {"authorization": self.headers.get("authorization") or ""})
                status, body = provider._token(form, self.headers.get("authorization") or "")
                self._answer(status, body)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.address = f"http://127.0.0.1:{self._server.server_address[1]}"
        self.issuer = public_issuer or self.address
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def rotate(self) -> None:
        """Sign with a new key and publish only it, as Dex on memory storage does at every restart: a token signed
        before is signed by a key the provider no longer publishes."""
        self._key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self._kid = uuid.uuid4().hex[:8]

    def mint(
        self,
        sub: str,
        *,
        audience: str | list[str] = WORKBENCH_AUDIENCE,
        jkt: str | None = None,
        lifetime: int = 300,
        omit: Collection[str] = (),
        **claims: Any,
    ) -> str:
        """A token this provider signs for ``sub`` at ``audience``, bound to ``jkt`` when given, without the claims named
        in ``omit``."""
        now = int(time.time())
        body: dict[str, Any] = {"iss": self.issuer, "sub": sub, "aud": audience, "iat": now, "exp": now + lifetime} | claims
        body = {name: value for name, value in body.items() if name not in omit}
        if jkt is not None:
            body["cnf"] = {"jkt": jkt}
        return jwt.encode(body, self._key, algorithm="RS256", headers={"kid": self._kid})

    def _authorize(self, query: Mapping[str, str]) -> tuple[int, str]:
        """The authorization endpoint for the reader client: the code, at its registered redirect, or a refusal."""
        if (query.get("client_id"), query.get("redirect_uri"), query.get("response_type")) != (READER_CLIENT_ID, self.reader_redirect, "code"):
            return 400, ""
        if query.get("code_challenge_method") != "S256" or not query.get("code_challenge"):
            return 400, ""
        code = uuid.uuid4().hex
        self._codes[code] = dict(query)
        return 302, f"{self.reader_redirect}?code={code}&state={query.get('state', '')}"

    def _code_grant(self, form: Mapping[str, str]) -> tuple[int, dict[str, Any]]:
        asked = self._codes.pop(form.get("code") or "", None)
        if asked is None or (form.get("client_id"), form.get("redirect_uri")) != (READER_CLIENT_ID, asked["redirect_uri"]):
            return 400, {"error": "invalid_grant"}
        challenge = base64.urlsafe_b64encode(hashlib.sha256((form.get("code_verifier") or "").encode()).digest()).rstrip(b"=").decode()
        if challenge != asked["code_challenge"]:
            return 400, {"error": "invalid_grant", "error_description": "the code verifier does not match its challenge"}
        audience = [LAKEHOUSE_AUDIENCE, READER_CLIENT_ID] if LAKEHOUSE_AUDIENCE_SCOPE in asked.get("scope", "").split() else READER_CLIENT_ID
        token = self.mint(READER_SUBJECT, audience=audience, azp=READER_CLIENT_ID)
        return 200, {"id_token": token} | self._issued(token)

    def _token(self, form: Mapping[str, str], authorization: str) -> tuple[int, dict[str, Any]]:
        if form.get("grant_type") == "authorization_code":
            return self._code_grant(form)
        expected = "Basic " + base64.b64encode(f"{CLIENT_ID}:{CLIENT_SECRET}".encode()).decode()
        if authorization != expected:
            return 401, {"error": "invalid_client"}
        if self.shape == "dex" and form.get("grant_type") == TOKEN_EXCHANGE:
            # Dex exchanges a token only for the upstream connector named by `connector_id`, never one of its own.
            return 400, {"error": "invalid_request", "error_description": "Requested connector does not exist."}
        if form.get("grant_type") != TOKEN_EXCHANGE:
            return 400, {"error": "unsupported_grant_type"}
        if form.get("subject_token_type") != ACCESS_TOKEN or form.get("requested_token_type") not in (None, ACCESS_TOKEN):
            return 400, {"error": "invalid_request"}
        if form.get("audience") != LAKEHOUSE_AUDIENCE or self.refuse_exchange:
            return 400, {"error": "invalid_target" if not self.refuse_exchange else "invalid_grant"}
        try:
            subject = jwt.decode(form.get("subject_token") or "", self._key.public_key(), algorithms=["RS256"], audience=WORKBENCH_AUDIENCE)
        except jwt.PyJWTError:
            return 400, {"error": "invalid_grant"}
        return 200, self._issued(self.mint(subject["sub"], audience=LAKEHOUSE_AUDIENCE)) | {"issued_token_type": ACCESS_TOKEN}

    @staticmethod
    def _issued(token: str) -> dict[str, Any]:
        return {"access_token": token, "token_type": "Bearer", "expires_in": 300}

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
