"""List every credential each workload of the chart mounts, and how it is renewed; fail on one with no renewal.

    uv run python scripts/mounted_credentials.py --render "<name>=<helm template args>" [--render ...]

`make chart-check` runs it over the development overlay and a platform's values. Each render is `helm template workbench
chart -n workbench <args>`; for every workload in it (a Deployment, StatefulSet, DaemonSet, Job or CronJob) it lists:

- each projected ServiceAccount token: issued and rotated by the kubelet, for one audience, valid its
  ``expirationSeconds`` (the kubelet rewrites the file at 80% of that);
- each Secret a volume mounts (a ``secret`` volume, or a ``secret`` source of a projected one), with how that Secret is
  renewed, from :data:`RENEWED` below;
- a ``configMap`` source is listed only when it is the cluster's CA bundle (public material);
- each credential the pod is issued in memory by the platform's secret store and never mounts (its store token, its
  database login), named by the setting that asks for it, with how it is renewed, from :data:`ISSUED` below.

It fails when a mounted Secret is not in :data:`RENEWED`, and when any container takes a Secret through its environment
(``secretKeyRef`` or ``secretRef``): every credential is a file read at use, or one issued in memory.

It fails, too, when a workload of :data:`GRANTLESS` holds anything: a volume that is not scratch space, a credential
issued in memory, a setting that names a secret store, a database, OpenFGA or a lakehouse, or a ServiceAccount token
the kubelet would automount. `derive` parses stored media, and holds nothing a hostile file could use (ADR 0043).
"""

from __future__ import annotations

import argparse
import shlex
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any, Final

import yaml
from pydantic import BaseModel


ROOT = Path(__file__).resolve().parent.parent
WORKLOADS: Final = frozenset({"Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob"})
#: How each Secret a pod may mount is renewed, keyed by the volume's name in the pod. A Secret volume not named here
#: fails the check.
RENEWED: Final[dict[str, str]] = {
    "oidc-client": "the issuer's: the exchange client's secret, which the platform's issuer rotates and its secret operator "
    "refreshes in the Secret; read at every exchange, so no restart (rendered only under auth.lakehouse.delegation=exchange)",
    "state-ca": "public material: the CA the state database's certificate is verified against (by the annotator, the descriptor reader "
    "and each service's proof recorder), renewed with that CA by the platform",
}
#: The credentials a pod is issued in memory by the platform's secret store, keyed by the setting that asks for them
#: (`workbench.governed.secret_store`). None is mounted, so none is in a Secret.
ISSUED: Final[dict[str, str]] = {
    "WORKBENCH_SECRET_STORE_ROLE": "issued in memory: the store token a login on the pod's projected token returns, at most an hour; "
    "logged in again at half its lease",
    "ANNOTATOR_STATE_LOGINS": "issued in memory: a database login of its own per lease (15 min, the store drops the role at its end); "
    "a pod's pool reads a new one once what is left of the held one no longer covers a pooled connection's 10 min, so no restart; "
    "the migration Job's one login is ended with its run (its store token revoked)",
    "WORKBENCH_DESCRIPTORS_LOGINS": "issued in memory: a database login of its own per lease, renewed as the annotator's",
    "WORKBENCH_PROOFS_LOGINS": "issued in memory: a database login of its own per lease, as the service's own proof recorder, renewed as the annotator's",
    "VIEWER_MEDIA_LINK_TRANSIT": "no credential in the pod: the store's transit key signs, its public versions verify, rotated by "
    "the store on its declared schedule (`autoRotatePeriod`, 30 days in development); a retired version is refused within 30 s",
}
#: The components that hold no grant, by their `app.kubernetes.io/component` label; each must be rendered.
GRANTLESS: Final = frozenset({"derive"})
#: The prefixes of the settings that name what a grantless workload may not reach.
_GRANTS: Final = (
    "WORKBENCH_SECRET_STORE",
    "WORKBENCH_LAKEHOUSE",
    "WORKBENCH_FGA",
    "WORKBENCH_DESCRIPTORS",
    "WORKBENCH_PROOFS",
    "ANNOTATOR_STATE",
    "WORKBENCH_OIDC",
    "WORKBENCH_OTEL_TOKEN",
)
#: The configMap a projected volume may carry beside a token: the cluster's CA bundle, public material.
CLUSTER_CA: Final = "kube-root-ca.crt"


class Mounted(BaseModel):
    """One credential a workload mounts."""

    workload: str
    volume: str
    what: str
    renewal: str | None


def _pod_spec(document: dict[str, Any]) -> dict[str, Any]:
    spec = document.get("spec") or {}
    if document["kind"] == "CronJob":
        spec = spec["jobTemplate"]["spec"]
    return spec["template"]["spec"]


def _mounted(name: str, pod: dict[str, Any]) -> Iterator[Mounted]:
    for volume in pod.get("volumes") or []:
        if "secret" in volume:
            yield Mounted(workload=name, volume=volume["name"], what=f"Secret {volume['secret']['secretName']}", renewal=RENEWED.get(volume["name"]))
        for source in (volume.get("projected") or {}).get("sources") or []:
            if token := source.get("serviceAccountToken"):
                audience = token.get("audience") or "the API server's"
                renewal = f"projected ServiceAccount token: the kubelet issues and rotates it, audience {audience}, {token.get('expirationSeconds', 3600)} s"
                yield Mounted(workload=name, volume=volume["name"], what="projected token", renewal=renewal)
            elif secret := source.get("secret"):
                yield Mounted(workload=name, volume=volume["name"], what=f"Secret {secret['name']}", renewal=RENEWED.get(volume["name"]))
            elif (source.get("configMap") or {}).get("name") == CLUSTER_CA:
                yield Mounted(workload=name, volume=volume["name"], what=f"configMap {CLUSTER_CA}", renewal="public material: the cluster's CA bundle")


def _issued(name: str, pod: dict[str, Any]) -> Iterator[Mounted]:
    for container in pod.get("containers") or []:
        for env in container.get("env") or []:
            if (renewal := ISSUED.get(env.get("name", ""))) is not None:
                yield Mounted(workload=name, volume=f"{container['name']}: {env['name']}", what=f"issued {env.get('value', '')}", renewal=renewal)


def _secrets_through_env(pod: dict[str, Any]) -> Iterator[str]:
    for container in [*(pod.get("initContainers") or []), *(pod.get("containers") or [])]:
        for env in container.get("env") or []:
            if "secretKeyRef" in (env.get("valueFrom") or {}):
                yield f"{container['name']}: {env['name']}"
        for source in container.get("envFrom") or []:
            if "secretRef" in source:
                yield f"{container['name']}: envFrom {source['secretRef'].get('name')}"


def _grants(name: str, pod: dict[str, Any]) -> Iterator[str]:
    """What the grantless workload ``name`` holds, each named."""
    if pod.get("automountServiceAccountToken") is not False:
        yield f"{name} would be given its ServiceAccount's token: automountServiceAccountToken is not false"
    for volume in pod.get("volumes") or []:
        if set(volume) - {"name"} != {"emptyDir"}:
            yield f"{name} mounts {volume['name']}, which is not scratch space"
    for container in [*(pod.get("initContainers") or []), *(pod.get("containers") or [])]:
        for env in container.get("env") or []:
            if env.get("name", "") in ISSUED or env.get("name", "").startswith(_GRANTS):
                yield f"{name} is given {env['name']}"
        if container.get("envFrom"):
            yield f"{name} takes its environment from another object"


def check(label: str, args: list[str]) -> int:
    """Print what the render ``label`` mounts; the number of failures."""
    rendered = subprocess.run(["helm", "template", "workbench", "chart", "-n", "workbench", *args], cwd=ROOT, capture_output=True, text=True, check=False)  # noqa: S603, S607 - helm on PATH and the caller's own arguments, as make runs it
    if rendered.returncode != 0:
        print(f"{label}: the render failed: {rendered.stderr.strip()}", file=sys.stderr)
        return 1
    failures = 0
    print(f"== {label}")
    grantless = set(GRANTLESS)
    for document in yaml.safe_load_all(rendered.stdout):
        if not document or document.get("kind") not in WORKLOADS:
            continue
        name = f"{document['kind']}/{document['metadata']['name']}"
        pod = _pod_spec(document)
        component = (document["metadata"].get("labels") or {}).get("app.kubernetes.io/component")
        if component in GRANTLESS:
            grantless.discard(component)
            held = list(_grants(name, pod))
            if not held:
                print(f"  {name}  holds no grant")
            for grant in held:
                print(f"{label}: {grant}", file=sys.stderr)
            failures += len(held)
        for mounted in [*_mounted(name, pod), *_issued(name, pod)]:
            print(f"  {mounted.workload}  {mounted.volume}  {mounted.what}  ->  {mounted.renewal or 'NO RENEWAL'}")
            if mounted.renewal is None:
                print(f"{label}: {name} mounts {mounted.what} (volume {mounted.volume}), which names no renewal", file=sys.stderr)
                failures += 1
        for leak in _secrets_through_env(pod):
            print(f"{label}: {name} takes a Secret through its environment ({leak}): mount it as a file", file=sys.stderr)
            failures += 1
    for component in sorted(grantless):
        print(f"{label}: no workload of {component} is rendered, so none is shown to hold no grant", file=sys.stderr)
        failures += 1
    return failures


def main() -> None:
    parser = argparse.ArgumentParser(prog="mounted_credentials", description=__doc__.splitlines()[0])
    parser.add_argument("--render", action="append", required=True, help="<name>=<helm template arguments>")
    renders = parser.parse_args().render
    failures = 0
    for render in renders:
        label, _, args = render.partition("=")
        failures += check(label, shlex.split(args))
    if failures:
        raise SystemExit(
            f"mounted_credentials: {failures} credential(s) mounted with no renewal, taken through the environment, or held by a workload that holds no grant"
        )


if __name__ == "__main__":
    main()
