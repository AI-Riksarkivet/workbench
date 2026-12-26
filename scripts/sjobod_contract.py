"""The workbench's vendored copy of Sjöbod's contract (`docs/sjobod/`) against the contract of the lakehouse as it runs now.

    uv run python scripts/sjobod_contract.py            # the check `make lint` and `dagger call lint` run
    uv run python scripts/sjobod_contract.py --refresh  # `make sjobod-contract-refresh`: vendor the current contract

The lakehouse keeps changing, and the workbench is checked against it as it is deployed, not against a pinned version.
"Current" is read, in this order:

- **the development estate's lakehouse**, when the cluster answers (`kubectl`, read only): the catalog the dev overlay
  names (`deploy/values-dev.yaml`'s `sjobod` source) serves its own OpenAPI document at `/openapi.json`, which is taken as
  it answers, and the commit its image is built from (the tag of the container serving that Service's port) gives the
  prose files beside it;
- **Sjöbod's `main`** otherwise (a gate run with no cluster, as CI's): the three files at the commit `main` names. That
  may be ahead of what is deployed, so read from a URL, a door changed there fails the day it merges, before it
  deploys; read from a local checkout, the day that checkout fetches it. The run says plainly that it read `main`, not
  the estate, and which commit of it.

Where Sjöbod's repository is, git does not say: each checkout names it in ``SJOBOD_CONTRACT_SOURCE`` (the host's
``~/.config/workbench/local.mk``, the Makefile's ``HOST_SETTINGS``; ``dagger call lint --sjobod-contract-source``), either
a local checkout of Sjöbod, read where it stands (its ``main`` is its ``origin/main`` as last fetched, else its own
``main``, named with its commit's date in the output; nothing in it is written or fetched), or a git URL, whose
``main`` and commits are fetched into a scratch repository for the run (commits only; a file's trees and blob as it is
read). Unset, the check fails saying so: there is no switch to skip it.

Nothing here needs a credential, and the source carries none: Sjöbod's repository is public, a URL naming a user or a
password is refused at load, and git runs with every prompt off (no terminal prompt, no askpass, ssh in batch mode)
and a deadline, so a repository that asks for one fails the run instead of waiting. The catalog serves its document to
anyone. A run that can read neither fails, saying so; it never passes on a contract it did not read.

What the workbench uses is declared in `docs/sjobod/used-doors.json`: the doors (method and path) and the terms (the
`x-sjobod-*` and `x-lance-*` headers it sends, the properties it reads). The suite's stand-in lakehouses fail the
test that sent them a request on a door or with a header that file does not declare (`tests/sjobod_doors.py`), so a call
the code starts making fails the suite until it is declared there.

A used door is compared at the schema level: its parameters, request body and responses, every `$ref` resolved and the
prose keys (`description`, `summary`, `title`, examples) dropped; any difference fails the check. A door the workbench
does not use may change freely, and the run lists what changed. The two prose files have no schema: a section of
either that changed and names a used term fails, any other changed section is listed.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Final
from urllib.parse import urlsplit

import httpx
import yaml
from pydantic import BaseModel, ConfigDict


ROOT: Final = Path(__file__).resolve().parent.parent
VENDORED: Final = ROOT / "docs/sjobod"
USED_DOORS: Final = VENDORED / "used-doors.json"
#: The setting that names Sjöbod's repository: a local checkout's path or a git URL. It has no default in git.
SOURCE_SETTING: Final = "SJOBOD_CONTRACT_SOURCE"
OPENAPI: Final = "catalog-openapi.json"
PROSE: Final = ("COMMIT-EVENTS.md", "WRITE-GOVERNANCE.md")
#: Keys of an OpenAPI object that carry prose for a reader and nothing a client is held to.
COSMETIC: Final = frozenset({"description", "summary", "title", "example", "examples"})
#: Keys whose value maps names chosen by the document (a property, a status, a media type) to objects: none of those
#: names is a cosmetic keyword, whatever it is spelled.
NAME_MAPS: Final = frozenset({"properties", "patternProperties", "responses", "content", "headers", "$defs", "definitions", "parameters"})
HTTP_METHODS: Final = frozenset({"get", "put", "post", "delete", "patch", "head", "options", "trace"})
FETCH_TIMEOUT_S: Final = 20.0
KUBECTL_TIMEOUT: Final = "5s"
#: An image tag that names the commit it was built from: the dev estate tags every image by its short or full sha.
COMMIT_TAG: Final = re.compile(r"[0-9a-f]{7,40}")


class UsedDoor(BaseModel):
    """One door of the catalog the workbench calls, as the spec names it."""

    model_config = ConfigDict(frozen=True)

    method: str
    path: str
    #: Which part of the workbench calls it, for whoever reads a failure.
    by: str


class UsedDoors(BaseModel):
    """`docs/sjobod/used-doors.json`: the doors the workbench calls and the terms it sends or reads."""

    doors: list[UsedDoor]
    terms: list[str]

    @classmethod
    def declared(cls) -> UsedDoors:
        return cls.model_validate_json(USED_DOORS.read_bytes())

    def door(self, method: str, template: str) -> UsedDoor | None:
        return next((d for d in self.doors if d.method == method.lower() and d.path == template), None)


class Contract(BaseModel):
    """Sjöbod's published contract at one commit."""

    #: Where it was read, in plain words.
    where: str
    #: The Sjöbod commit it is from.
    commit: str
    openapi: dict[str, Any]
    prose: dict[str, str]


class Findings(BaseModel):
    """What differs between the vendored contract and the current one."""

    used: list[str] = []
    unused: list[str] = []


class ContractUnreadableError(RuntimeError):
    """The current contract could not be read from where it was looked for."""


class SourceUnsetError(RuntimeError):
    """This checkout names no Sjöbod repository to read the contract from, or names one that cannot be one."""


def template_of(spec: dict[str, Any], method: str, path: str) -> str | None:
    """The spec's path template ``method`` on ``path`` (a request's path, its segments percent-encoded) is served at;
    of several that match, the one with the most literal segments. None when the spec has no such door."""
    segments = path.rstrip("/").split("/")
    best: tuple[int, str] | None = None
    for template, operations in spec["paths"].items():
        parts = template.split("/")
        if len(parts) != len(segments) or method.lower() not in operations:
            continue
        if all(p == s or (p.startswith("{") and p.endswith("}") and s) for p, s in zip(parts, segments, strict=True)):
            literal = sum(1 for p in parts if not p.startswith("{"))
            if best is None or literal > best[0]:
                best = (literal, template)
    return best[1] if best else None


def _pointer(spec: dict[str, Any], ref: str) -> object:
    node: Any = spec
    for part in ref.removeprefix("#/").split("/"):
        key = part.replace("~1", "/").replace("~0", "~")
        if not isinstance(node, dict) or key not in node:
            raise ContractUnreadableError(f"the document's reference {ref} names nothing in it")
        node = node[key]
    return node


def resolved(spec: dict[str, Any], node: object, *, names: bool = False, refs: tuple[str, ...] = ()) -> object:
    """``node`` with every ``$ref`` replaced by what it names (a reference back into its own chain kept as the name),
    the prose keys dropped, parameters keyed by where and what they are, and ``required`` and ``enum`` as sets."""
    if isinstance(node, list):
        return [resolved(spec, item, refs=refs) for item in node]
    if not isinstance(node, dict):
        return node
    if "$ref" in node:
        ref = node["$ref"]
        if ref in refs:
            return {"$ref": ref}
        siblings = {k: v for k, v in node.items() if k != "$ref"}
        target = _pointer(spec, ref)
        if not isinstance(target, dict):
            raise ContractUnreadableError(f"the document's reference {ref} names no object in it")
        return resolved(spec, {**target, **siblings}, refs=(*refs, ref))
    out: dict[str, Any] = {}
    for key, value in node.items():
        if not names and key in COSMETIC:
            continue
        if not names and key == "parameters" and isinstance(value, list):
            params = [resolved(spec, p, refs=refs) for p in value]
            out[key] = {f"{p.get('in')}:{p.get('name')}": p for p in params if isinstance(p, dict)}
        elif not names and key in ("required", "enum") and isinstance(value, list):
            out[key] = sorted(value, key=json.dumps)
        else:
            out[key] = resolved(spec, value, names=not names and key in NAME_MAPS, refs=refs)
    return out


def operation(spec: dict[str, Any], method: str, template: str) -> object:
    """The operation ``method`` at ``template``, resolved, with its path's own parameters merged in; None when absent."""
    path = spec["paths"].get(template)
    if path is None or method not in path:
        return None
    op = dict(path[method])
    op["parameters"] = [*path.get("parameters", []), *op.get("parameters", [])]
    return resolved(spec, op)


def differences(old: object, new: object, at: str = "") -> list[str]:
    """Where ``new`` differs from ``old``, as paths into the operation."""
    if isinstance(old, dict) and isinstance(new, dict):
        found: list[str] = []
        for key in sorted(old.keys() | new.keys()):
            if key not in new:
                found.append(f"{at}/{key} removed")
            elif key not in old:
                found.append(f"{at}/{key} added")
            else:
                found.extend(differences(old[key], new[key], f"{at}/{key}"))
        return found
    if old != new:
        return [f"{at or '/'}: {json.dumps(old)[:120]} -> {json.dumps(new)[:120]}"]
    return []


def compare_openapi(vendored: dict[str, Any], current: dict[str, Any], used: UsedDoors) -> Findings:
    findings = Findings()
    doors = {(method, template) for spec in (vendored, current) for template, ops in spec["paths"].items() for method in ops if method in HTTP_METHODS}
    for method, template in sorted(doors, key=lambda d: (d[1], d[0])):
        changes = differences(operation(vendored, method, template), operation(current, method, template))
        if not changes:
            continue
        door = used.door(method, template)
        what = f"{method.upper()} {template}"
        if door is None:
            findings.unused.append(f"{what}: {len(changes)} change(s)")
        else:
            findings.used.extend(f"{what} ({door.by}) {change}" for change in changes)
    for door in used.doors:
        if door.path not in vendored["paths"] or door.method not in vendored["paths"][door.path]:
            findings.used.append(f"{door.method.upper()} {door.path} is declared used but the vendored contract has no such door")
    return findings


def sections(markdown: str) -> dict[str, str]:
    """A markdown document by its headings (outside code fences): each heading's text to its section's lines."""
    out: dict[str, list[str]] = {"(preamble)": []}
    current = "(preamble)"
    fenced = False
    for line in markdown.splitlines():
        if line.lstrip().startswith("```"):
            fenced = not fenced
        elif not fenced and line.startswith("#"):
            current = line.strip()
            while current in out:
                current += " (again)"
            out[current] = []
            continue
        out[current].append(line)
    return {heading: "\n".join(lines).strip() for heading, lines in out.items()}


def compare_prose(name: str, vendored: str, current: str, used: UsedDoors) -> Findings:
    findings = Findings()
    old, new = sections(vendored), sections(current)
    for heading in sorted(old.keys() | new.keys()):
        before, after = old.get(heading), new.get(heading)
        if before == after:
            continue
        change = "removed" if after is None else "added" if before is None else "changed"
        named = sorted(term for term in used.terms if term in (before or "") + (after or ""))
        if named:
            findings.used.append(f"{name} § {heading} {change}, naming {', '.join(named)}")
        else:
            findings.unused.append(f"{name} § {heading} {change}")
    return findings


def _get(url: str, *, headers: dict[str, str] | None = None) -> httpx.Response:
    try:
        answer = httpx.get(url, headers=headers, timeout=FETCH_TIMEOUT_S, follow_redirects=True)
    except httpx.HTTPError as exc:
        raise ContractUnreadableError(f"{url}: {exc}") from exc
    if answer.status_code != 200:
        raise ContractUnreadableError(f"{url} answered {answer.status_code}")
    return answer


#: How long one git call may take, a fetch included, before the run fails.
GIT_TIMEOUT_S: Final = 120.0
#: git with every way of asking for a credential off: a repository that asks for one fails the call.
GIT_NO_PROMPT: Final = {"GIT_TERMINAL_PROMPT": "0", "GIT_SSH_COMMAND": "ssh -oBatchMode=yes", "GIT_ASKPASS": "", "SSH_ASKPASS": ""}
#: A source in git's scp-like form, ``host:path`` or ``user@host:path``: a colon before any slash.
SCP_LIKE: Final = re.compile(r"^[^/:]+:")


class SjobodRepository:
    """Sjöbod's repository as this checkout names it (``SJOBOD_CONTRACT_SOURCE``), read through git."""

    def __init__(self, source: str, git_dir: Path, main_ref: str, env: dict[str, str], *, fetched: bool) -> None:
        self.source = source
        self._git_dir = git_dir
        self._main_ref = main_ref
        self._env = env
        self._fetched = fetched

    def _git(self, *args: str) -> str:
        return _git_output(["-C", str(self._git_dir), *args], f"Sjöbod's repository ({self.source})", self._env)

    def main(self) -> str:
        """The commit Sjöbod's ``main`` names, as this source holds it."""
        return self._git("rev-parse", "--verify", f"{self._main_ref}^{{commit}}").strip()

    def main_named(self) -> str:
        """Where ``main`` was read, in plain words: fetched now from a URL, or a checkout's ref as it last fetched it."""
        if self._fetched:
            return f"{self.source}, fetched now"
        dated = self._git("log", "-1", "--format=%cs", self._main_ref).strip()
        ref = self._main_ref.removeprefix("refs/remotes/").removeprefix("refs/heads/")
        return f"{self.source}'s {ref} of {dated}, as last fetched"

    def file(self, commit: str, name: str) -> str:
        """``docs/<name>`` of Sjöbod at ``commit`` (a full or short sha)."""
        try:
            full = self._git("rev-parse", "--verify", f"{commit}^{{commit}}").strip()
        except ContractUnreadableError as exc:
            if self._fetched:
                raise ContractUnreadableError(f"{self.source} has no commit {commit} in the history of its main, the only one fetched") from exc
            raise ContractUnreadableError(f"Sjöbod's checkout {self.source} holds no commit {commit}; fetch it there") from exc
        return self._git("show", f"{full}:docs/{name}")


def _git_output(args: list[str], what: str, env: dict[str, str]) -> str:
    binary = shutil.which("git")
    if binary is None:
        raise ContractUnreadableError("git is not installed, and Sjöbod's repository is read through it")
    try:
        answer = subprocess.run([binary, *args], capture_output=True, text=True, check=False, env=env, timeout=GIT_TIMEOUT_S)  # noqa: S603 - a fixed binary, arguments from git and the setting
    except subprocess.TimeoutExpired as exc:
        raise ContractUnreadableError(f"{what}: git {' '.join(args[2:])} took longer than {GIT_TIMEOUT_S:.0f} s") from exc
    if answer.returncode != 0:
        raise ContractUnreadableError(f"{what}: git {' '.join(args[2:])} failed: {answer.stderr.strip()}")
    return answer.stdout


def _refuse_credential(source: str) -> None:
    """A source naming a user or a password is refused: Sjöbod's repository is read without a credential."""
    parts = urlsplit(source) if "://" in source else None
    named = (parts is not None and (parts.username is not None or parts.password is not None)) or (
        parts is None and SCP_LIKE.match(source) is not None and "@" in source.split(":", 1)[0]
    )
    if named:
        raise SourceUnsetError(f"{SOURCE_SETTING} names a user or a password; Sjöbod's repository is read without a credential, so name it without one")


@contextmanager
def sjobod_repository(source: str | None) -> Generator[SjobodRepository]:
    """Sjöbod's repository at ``source``: a local checkout read where it stands, or a git URL fetched for this run alone."""
    if not source:
        raise SourceUnsetError(
            f"{SOURCE_SETTING} is not set: name Sjöbod's repository, a local checkout's path or a git URL, in this host's"
            f" settings (`export {SOURCE_SETTING} := <path or URL>` in ~/.config/workbench/local.mk), or pass"
            " `dagger call lint --sjobod-contract-source=<git URL>`. There is no switch to skip the check."
        )
    _refuse_credential(source)
    env = {**os.environ, **GIT_NO_PROMPT}
    if "://" not in source and SCP_LIKE.match(source) is None:
        checkout = Path(source).expanduser()
        if not checkout.is_dir():
            raise SourceUnsetError(f"{SOURCE_SETTING} names {source}: no such directory, and no URL")
        git_dir = checkout.resolve()
        # The checkout itself, never a repository above it; and read as it stands, nothing fetched into it.
        local = {**env, "GIT_CEILING_DIRECTORIES": str(git_dir.parent), "GIT_NO_LAZY_FETCH": "1"}
        mains = ["refs/remotes/origin/main", "refs/heads/main"]
        found = _git_output(["-C", str(git_dir), "for-each-ref", "--format=%(refname)", *mains], f"Sjöbod's checkout {source}", local).split()
        if not found:
            raise ContractUnreadableError(f"Sjöbod's checkout {source} has neither origin/main nor main")
        yield SjobodRepository(source, git_dir, mains[0] if mains[0] in found else mains[1], local, fetched=False)
        return
    with tempfile.TemporaryDirectory(prefix="sjobod-contract-") as scratch:
        what = f"Sjöbod's repository ({source})"
        _git_output(["-C", scratch, "init", "--quiet", "--bare"], what, env)
        _git_output(["-C", scratch, "remote", "add", "source", source], what, env)
        try:
            # Every commit, no tree or blob: a short sha resolves, and the files read are fetched as they are read.
            _git_output(["-C", scratch, "fetch", "--quiet", "--no-tags", "--filter=tree:0", "source", "+refs/heads/main:refs/remotes/source/main"], what, env)
        except ContractUnreadableError as exc:
            raise ContractUnreadableError(f"{exc}; is {source} Sjöbod's repository and readable without a credential? set {SOURCE_SETTING}") from exc
        yield SjobodRepository(source, Path(scratch), "refs/remotes/source/main", env, fetched=True)


def _document(text: str, where: str) -> dict[str, Any]:
    """``text`` read as a JSON object, or the contract is unreadable."""
    try:
        document = json.loads(text)
    except ValueError as exc:
        raise ContractUnreadableError(f"{where} is not JSON: {exc}") from exc
    if not isinstance(document, dict):
        raise ContractUnreadableError(f"{where} is no JSON object")
    return document


def at_commit(sjobod: SjobodRepository, commit: str, where: str) -> Contract:
    openapi = _document(sjobod.file(commit, OPENAPI), f"Sjöbod's docs/{OPENAPI} at {commit}")
    return Contract(where=where, commit=commit, openapi=openapi, prose={name: sjobod.file(commit, name) for name in PROSE})


def commit_of(image: str) -> str | None:
    """The Sjöbod commit ``image`` was built from, when its tag names one; None for an image pinned by digest or tagged by
    a name, which says nothing about the commit."""
    if "@" in image:
        return None
    tag = image.rpartition("/")[2].partition(":")[2]
    return tag if COMMIT_TAG.fullmatch(tag) else None


def _kubectl(context: str | None, *args: str) -> str | None:
    binary = shutil.which("kubectl")
    if binary is None:
        return None
    pinned = [f"--context={context}"] if context else []
    answer = subprocess.run([binary, f"--request-timeout={KUBECTL_TIMEOUT}", *pinned, *args], capture_output=True, text=True, check=False)  # noqa: S603 - a fixed binary, arguments from git
    return answer.stdout if answer.returncode == 0 else None


def _kube_json(context: str, *args: str) -> dict[str, Any] | None:
    raw = _kubectl(context, *args, "-o", "json")
    if raw is None:
        return None
    try:
        return _document(raw, "kubectl's answer")
    except ContractUnreadableError:
        return None


class _Source(BaseModel):
    model_config = ConfigDict(extra="ignore")

    kind: str
    uri: str | None = None


class _DevValues(BaseModel):
    model_config = ConfigDict(extra="ignore")

    sources: list[_Source]


def deployed(sjobod: SjobodRepository) -> tuple[Contract | None, str]:
    """The contract of the development estate's lakehouse, or None and why it could not be read from the cluster.

    The cluster is the one `make deploy-dev` deploys to: kubectl's current context under the caller's KUBECONFIG, read
    once and pinned for every call after it, and named in the answer."""
    values = _DevValues.model_validate(yaml.safe_load((ROOT / "deploy/values-dev.yaml").read_text(encoding="utf-8")))
    uri = next((s.uri for s in values.sources if s.kind == "sjobod" and s.uri), None)
    if uri is None:
        return None, "deploy/values-dev.yaml names no Sjöbod source by address"
    parts = urlsplit(uri)
    labels = (parts.hostname or "").split(".")
    if len(labels) < 3 or labels[2] != "svc" or parts.port is None:
        return None, f"{uri} is no in-cluster Service address with a port"
    name, namespace = labels[0], labels[1]
    kubeconfig = os.environ.get("KUBECONFIG", "~/.kube/config")
    context = (_kubectl(None, "config", "current-context") or "").strip()
    if not context:
        return None, f"kubectl names no current context (KUBECONFIG {kubeconfig})"
    cluster = f"kubectl context {context}, KUBECONFIG {kubeconfig}"
    service = _kube_json(context, "--namespace", namespace, "get", "service", name)
    if service is None:
        return None, f"the cluster did not answer for the Service {namespace}/{name} ({cluster})"
    port = next((p for p in service["spec"]["ports"] if p["port"] == parts.port), None)
    if port is None:
        return None, f"the Service {namespace}/{name} has no port {parts.port} ({cluster})"
    selector = ",".join(f"{k}={v}" for k, v in service["spec"].get("selector", {}).items())
    pods = _kube_json(context, "--namespace", namespace, "get", "pods", "-l", selector, "--field-selector=status.phase=Running") or {"items": []}
    target = port.get("targetPort", port["port"])
    images = {
        container["image"]
        for pod in pods["items"]
        for container in pod["spec"]["containers"]
        if any(target in (p.get("name"), p.get("containerPort")) for p in container.get("ports", []))
    }
    if len(images) != 1:
        return None, f"the pods behind {namespace}/{name} run {sorted(images) or 'no image'} on its port, not one image ({cluster})"
    image = images.pop()
    commit = commit_of(image)
    if commit is None:
        return None, f"the lakehouse runs {image}, whose tag names no Sjöbod commit to read the prose files at ({cluster})"
    served_at = f"{parts.scheme}://{service['spec']['clusterIP']}:{parts.port}/openapi.json"
    try:
        served = _document(_get(served_at).text, served_at)
    except ContractUnreadableError as exc:
        return None, f"the cluster answered but its catalog did not ({exc}; {cluster})"
    where = f"the development estate's lakehouse ({image}, its own /openapi.json; {cluster})"
    return Contract(where=where, commit=commit, openapi=served, prose={n: sjobod.file(commit, n) for n in PROSE}), ""


def current(sjobod: SjobodRepository) -> Contract:
    contract, why = deployed(sjobod)
    if contract is not None:
        return contract
    return at_commit(sjobod, sjobod.main(), f"Sjöbod's main ({sjobod.main_named()}), NOT the deployed lakehouse ({why}), which main may be ahead of")


def vendored() -> Contract:
    return Contract(
        where="docs/sjobod",
        commit="vendored",
        openapi=_document((VENDORED / OPENAPI).read_text(encoding="utf-8"), f"docs/sjobod/{OPENAPI}"),
        prose={name: (VENDORED / name).read_text(encoding="utf-8") for name in PROSE},
    )


def check(mine: Contract, theirs: Contract, used: UsedDoors) -> Findings:
    findings = compare_openapi(mine.openapi, theirs.openapi, used)
    for name in PROSE:
        found = compare_prose(name, mine.prose[name], theirs.prose[name], used)
        findings.used.extend(found.used)
        findings.unused.extend(found.unused)
    return findings


def refresh(sjobod: SjobodRepository, theirs: Contract) -> None:
    """Write the current contract over the vendored copy, from Sjöbod's repository at its commit; refused when the
    document the lakehouse serves is not that commit's."""
    published = _document(sjobod.file(theirs.commit, OPENAPI), f"Sjöbod's docs/{OPENAPI} at {theirs.commit}")
    if published != theirs.openapi:
        raise ContractUnreadableError(f"what {theirs.where} serves is not Sjöbod's docs/{OPENAPI} at {theirs.commit}: not vendored")
    (VENDORED / OPENAPI).write_text(sjobod.file(theirs.commit, OPENAPI), encoding="utf-8")
    for name, text in theirs.prose.items():
        (VENDORED / name).write_text(text, encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="The vendored copy of Sjöbod's contract against the lakehouse's current one.")
    parser.add_argument("--refresh", action="store_true", help="vendor the current contract into docs/sjobod")
    args = parser.parse_args()
    used = UsedDoors.declared()
    try:
        with sjobod_repository(os.environ.get(SOURCE_SETTING, "").strip()) as sjobod:
            theirs = current(sjobod)
            findings = check(vendored(), theirs, used)
            report(findings, theirs)
            if args.refresh:
                refresh(sjobod, theirs)
                print(f"sjobod-contract: docs/sjobod now holds Sjöbod {theirs.commit}: record it in docs/sjobod/PROVENANCE.md")
                return
    except SourceUnsetError as exc:
        print(f"sjobod-contract: FAILED: {exc}", file=sys.stderr)
        raise SystemExit(2) from exc
    except ContractUnreadableError as exc:
        print(f"sjobod-contract: FAILED: the lakehouse's current contract could not be read: {exc}", file=sys.stderr)
        raise SystemExit(2) from exc
    if findings.used:
        print("sjobod-contract: FAILED: a door the workbench uses changed; change the workbench with it, then `make sjobod-contract-refresh`", file=sys.stderr)
        raise SystemExit(1)
    print("sjobod-contract: every door the workbench uses is as vendored" + ("" if findings.unused or findings.used else "; nothing changed"))


def report(findings: Findings, theirs: Contract) -> None:
    print(f"sjobod-contract: docs/sjobod against {theirs.where}, Sjöbod {theirs.commit}")
    for line in findings.unused:
        print(f"  changed, not used by the workbench: {line}")
    for line in findings.used:
        print(f"  CHANGED, USED by the workbench: {line}", file=sys.stderr)


if __name__ == "__main__":
    main()
