"""The workbench's vendored copy of rask's contract (`docs/rask/`) against the contract of the lakehouse as it runs now.

    uv run python scripts/rask_contract.py            # the check `make lint` and `dagger call lint` run
    uv run python scripts/rask_contract.py --refresh  # `make rask-contract-refresh`: vendor the current contract

The lakehouse keeps changing, and the workbench is checked against it as it is deployed, not against a pinned version.
"Current" is read, in this order:

- **the development estate's lakehouse**, when the cluster answers (`kubectl`, read only): the catalog the dev overlay
  names (`deploy/values-dev.yaml`'s `rask` source) serves its own OpenAPI document at `/openapi.json`, which is taken as
  it answers, and the commit its image is built from (the tag of the container serving that Service's port) gives the
  prose files beside it;
- **rask's `main`** otherwise (a gate run with no cluster, as CI's): the three files at the commit `main` names on
  GitHub. That may be ahead of what is deployed, so a door changed there fails the day it merges, before it deploys;
  the run says plainly that it read `main`, not the estate.

Neither needs a credential: rask's repository is public and its catalog serves its document to anyone. A run that can
read neither fails, saying so; it never passes on a contract it did not read.

What the workbench uses is declared in `docs/rask/used-doors.json`: the doors (method and path) and the terms (the
`x-rask-*` and `x-lance-*` headers it sends, the properties it reads). The suite's stand-in lakehouses fail the
test that sent them a request on a door or with a header that file does not declare (`tests/rask_doors.py`), so a call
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
from pathlib import Path
from typing import Any, Final
from urllib.parse import urlsplit

import httpx
import yaml
from pydantic import BaseModel, ConfigDict


ROOT: Final = Path(__file__).resolve().parent.parent
VENDORED: Final = ROOT / "docs/rask"
USED_DOORS: Final = VENDORED / "used-doors.json"
RASK_REPOSITORY: Final = "AI-Riksarkivet/rask"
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
    """`docs/rask/used-doors.json`: the doors the workbench calls and the terms it sends or reads."""

    doors: list[UsedDoor]
    terms: list[str]

    @classmethod
    def declared(cls) -> UsedDoors:
        return cls.model_validate_json(USED_DOORS.read_bytes())

    def door(self, method: str, template: str) -> UsedDoor | None:
        return next((d for d in self.doors if d.method == method.lower() and d.path == template), None)


class Contract(BaseModel):
    """rask's published contract at one commit."""

    #: Where it was read, in plain words.
    where: str
    #: The rask commit it is from.
    commit: str
    openapi: dict[str, Any]
    prose: dict[str, str]


class Findings(BaseModel):
    """What differs between the vendored contract and the current one."""

    used: list[str] = []
    unused: list[str] = []


class ContractUnreadableError(RuntimeError):
    """The current contract could not be read from where it was looked for."""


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


def rask_file(commit: str, name: str) -> str:
    """``docs/<name>`` of rask at ``commit``, from its public repository."""
    return _get(f"https://raw.githubusercontent.com/{RASK_REPOSITORY}/{commit}/docs/{name}").text


def rask_main() -> str:
    """The commit rask's ``main`` names on GitHub, read from the repository's advertised refs (git's smart HTTP, no API
    and no credential)."""
    answer = _get(f"https://github.com/{RASK_REPOSITORY}.git/info/refs?service=git-upload-pack")
    for line in answer.text.splitlines():
        sha, _, ref = line[4:].partition(" ")
        if ref.split("\0")[0] == "refs/heads/main" and len(sha) == 40:
            return sha
    raise ContractUnreadableError(f"{RASK_REPOSITORY} advertises no refs/heads/main")


def _document(text: str, where: str) -> dict[str, Any]:
    """``text`` read as a JSON object, or the contract is unreadable."""
    try:
        document = json.loads(text)
    except ValueError as exc:
        raise ContractUnreadableError(f"{where} is not JSON: {exc}") from exc
    if not isinstance(document, dict):
        raise ContractUnreadableError(f"{where} is no JSON object")
    return document


def at_commit(commit: str, where: str) -> Contract:
    openapi = _document(rask_file(commit, OPENAPI), f"rask's docs/{OPENAPI} at {commit}")
    return Contract(where=where, commit=commit, openapi=openapi, prose={name: rask_file(commit, name) for name in PROSE})


def commit_of(image: str) -> str | None:
    """The rask commit ``image`` was built from, when its tag names one; None for an image pinned by digest or tagged by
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


def deployed() -> tuple[Contract | None, str]:
    """The contract of the development estate's lakehouse, or None and why it could not be read from the cluster.

    The cluster is the one `make deploy-dev` deploys to: kubectl's current context under the caller's KUBECONFIG, read
    once and pinned for every call after it, and named in the answer."""
    values = _DevValues.model_validate(yaml.safe_load((ROOT / "deploy/values-dev.yaml").read_text(encoding="utf-8")))
    uri = next((s.uri for s in values.sources if s.kind == "rask" and s.uri), None)
    if uri is None:
        return None, "deploy/values-dev.yaml names no rask source by address"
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
        return None, f"the lakehouse runs {image}, whose tag names no rask commit to read the prose files at ({cluster})"
    served_at = f"{parts.scheme}://{service['spec']['clusterIP']}:{parts.port}/openapi.json"
    try:
        served = _document(_get(served_at).text, served_at)
    except ContractUnreadableError as exc:
        return None, f"the cluster answered but its catalog did not ({exc}; {cluster})"
    where = f"the development estate's lakehouse ({image}, its own /openapi.json; {cluster})"
    return Contract(where=where, commit=commit, openapi=served, prose={n: rask_file(commit, n) for n in PROSE}), ""


def current() -> Contract:
    contract, why = deployed()
    if contract is not None:
        return contract
    return at_commit(rask_main(), f"rask's main on GitHub ({RASK_REPOSITORY}), NOT the deployed lakehouse ({why}), which main may be ahead of")


def vendored() -> Contract:
    return Contract(
        where="docs/rask",
        commit="vendored",
        openapi=_document((VENDORED / OPENAPI).read_text(encoding="utf-8"), f"docs/rask/{OPENAPI}"),
        prose={name: (VENDORED / name).read_text(encoding="utf-8") for name in PROSE},
    )


def check(mine: Contract, theirs: Contract, used: UsedDoors) -> Findings:
    findings = compare_openapi(mine.openapi, theirs.openapi, used)
    for name in PROSE:
        found = compare_prose(name, mine.prose[name], theirs.prose[name], used)
        findings.used.extend(found.used)
        findings.unused.extend(found.unused)
    return findings


def refresh(theirs: Contract) -> None:
    """Write the current contract over the vendored copy, from rask's repository at its commit; refused when the
    document the lakehouse serves is not that commit's."""
    published = _document(rask_file(theirs.commit, OPENAPI), f"rask's docs/{OPENAPI} at {theirs.commit}")
    if published != theirs.openapi:
        raise ContractUnreadableError(f"what {theirs.where} serves is not rask's docs/{OPENAPI} at {theirs.commit}: not vendored")
    (VENDORED / OPENAPI).write_text(rask_file(theirs.commit, OPENAPI), encoding="utf-8")
    for name, text in theirs.prose.items():
        (VENDORED / name).write_text(text, encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="The vendored copy of rask's contract against the lakehouse's current one.")
    parser.add_argument("--refresh", action="store_true", help="vendor the current contract into docs/rask")
    args = parser.parse_args()
    used = UsedDoors.declared()
    try:
        theirs = current()
        findings = check(vendored(), theirs, used)
    except ContractUnreadableError as exc:
        print(f"rask-contract: FAILED: the lakehouse's current contract could not be read: {exc}", file=sys.stderr)
        raise SystemExit(2) from exc
    print(f"rask-contract: docs/rask against {theirs.where}, rask {theirs.commit}")
    for line in findings.unused:
        print(f"  changed, not used by the workbench: {line}")
    for line in findings.used:
        print(f"  CHANGED, USED by the workbench: {line}", file=sys.stderr)
    if args.refresh:
        refresh(theirs)
        print(f"rask-contract: docs/rask now holds rask {theirs.commit}: record it in docs/rask/PROVENANCE.md")
        return
    if findings.used:
        print("rask-contract: FAILED: a door the workbench uses changed; change the workbench with it, then `make rask-contract-refresh`", file=sys.stderr)
        raise SystemExit(1)
    print("rask-contract: every door the workbench uses is as vendored" + ("" if findings.unused or findings.used else "; nothing changed"))


if __name__ == "__main__":
    main()
