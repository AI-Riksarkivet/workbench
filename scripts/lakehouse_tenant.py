"""Check a tenant file the workbench asks a lakehouse's estate to admit against the release it is asked for.

    helm template workbench chart -n workbench <args> | uv run python scripts/lakehouse_tenant.py deploy/lakehouse-tenant.yaml --namespace workbench

`scripts/chart-refusals.sh` runs it over the development overlay, and over renders and copies of the file it must refuse
(`make chart-check`). The release applies none of the file (the estate's administrator does), so nothing at render ties
the two together but this. The file must hold:

- only the lakehouse's resources (`sjobod.dev/v1alpha1`), each (kind, name) once and each project and warehouse id once,
  all in one namespace that is not the release's own: a release that could write its own namespace's resources would
  grant itself;
- every `projectRef`, `warehouseRef` and `roleRef` naming a resource of the file: the operator resolves a reference only
  within the resource's own namespace, and one that names nothing waits for ever;
- every pod it names (`kubernetes~system:serviceaccount:<namespace>:<name>`) as a ServiceAccount the render makes, in
  the release's namespace: a renamed account would hold a grant nobody presents, and one elsewhere is not the
  release's to ask for;
- a pod only as `reader` or `writer`, and never among a project's admins or a role's members;
- `writer` for a pod on exactly the whole warehouses the render writes to, each for the pod that writes it: the
  annotator's on the warehouse it publishes into (`ANNOTATOR_PUBLISH_WAREHOUSE`) and the demo loader's on the warehouse
  of the namespace it loads (`--namespace`). A render with no annotator naming its publish warehouse, or a loader naming
  no namespace, is refused rather than taken to write nothing;
- where the render carries a loader, `reader` on its warehouse for the viewer and the annotator, which show and label
  what it loads.

It reads no resource definition (the workbench vendors none of Sjöbod's), so a field the definitions refuse is found by
the operator, on the resource. Each failure is printed and the exit status is 1.
"""

from __future__ import annotations

import argparse
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Final

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError


API_VERSION: Final = "sjobod.dev/v1alpha1"
POD_PRINCIPAL: Final = "kubernetes~system:serviceaccount:"
POD_RELATIONS: Final = ("reader", "writer")
COMPONENT: Final = "app.kubernetes.io/component"


class Read(BaseModel):
    """A manifest as far as this check reads it: every other field is the definitions' to judge."""

    model_config = ConfigDict(extra="ignore")


class Ref(Read):
    name: str


class Metadata(Read):
    name: str
    namespace: str = ""
    labels: dict[str, str] = Field(default_factory=dict)


class NamespaceTarget(Read):
    warehouse: Ref | None = Field(default=None, alias="warehouseRef")


class Target(Read):
    project: Ref | None = Field(default=None, alias="projectRef")
    warehouse: Ref | None = Field(default=None, alias="warehouseRef")
    namespace: NamespaceTarget | None = None


class Spec(Read):
    """The fields of the four kinds' specs this check reads; which of them a kind must carry is `REQUIRED`."""

    id: str | None = None
    admins: list[str] = Field(default_factory=list)
    members: list[str] = Field(default_factory=list)
    project: Ref | None = Field(default=None, alias="projectRef")
    target: Target | None = None
    relation: str | None = None
    principal: str | None = None
    role: Ref | None = Field(default=None, alias="roleRef")


class Resource(Read):
    api_version: str = Field(alias="apiVersion")
    kind: str
    metadata: Metadata
    spec: Spec

    @property
    def named(self) -> str:
        return f"{self.kind} {self.metadata.name}"

    def references(self) -> list[tuple[str, str]]:
        """Each (kind, name) the resource refers to."""
        target = self.spec.target or Target()
        within = target.namespace or NamespaceTarget()
        refs = [
            ("LakehouseProject", self.spec.project),
            ("LakehouseProject", target.project),
            ("LakehouseWarehouse", target.warehouse),
            ("LakehouseWarehouse", within.warehouse),
            ("LakehouseRole", self.spec.role),
        ]
        return [(kind, ref.name) for kind, ref in refs if ref is not None]


#: The spec fields each kind must carry for this check to judge it: the model's name, and the file's.
REQUIRED: Final[dict[str, dict[str, str]]] = {
    "LakehouseProject": {"id": "id"},
    "LakehouseWarehouse": {"id": "id", "project": "projectRef"},
    "LakehouseRole": {"project": "projectRef"},
    "LakehouseGrant": {"target": "target", "relation": "relation"},
}


class EnvVar(Read):
    name: str
    value: str | None = None


class Container(Read):
    env: list[EnvVar] = Field(default_factory=list)
    args: list[str] = Field(default_factory=list)


class PodSpec(Read):
    account: str = Field(default="", alias="serviceAccountName")
    containers: list[Container] = Field(default_factory=list)


class PodTemplate(Read):
    spec: PodSpec


class WorkloadSpec(Read):
    template: PodTemplate


class Workload(Read):
    kind: str
    metadata: Metadata
    spec: WorkloadSpec


class Release(BaseModel):
    """What a rendered release says of itself: its namespace, its ServiceAccounts and its Deployments and Jobs."""

    namespace: str
    accounts: set[str]
    workloads: list[Workload]

    def principal(self, account: str) -> str:
        return f"{POD_PRINCIPAL}{self.namespace}:{account}"

    def pods(self, kind: str, component: str) -> list[PodSpec]:
        return [w.spec.template.spec for w in self.workloads if w.kind == kind and w.metadata.labels.get(COMPONENT) == component]

    def principal_of(self, component: str) -> str | None:
        """The principal of that component's Deployment, where the render carries one."""
        pods = self.pods("Deployment", component)
        return self.principal(pods[0].account) if pods else None


def located(error: ValidationError) -> list[str]:
    """Each of a validation's errors as `<field path>: <what is wrong>`."""
    return [f"{'.'.join(str(part) for part in e['loc'])}: {e['msg']}" for e in error.errors()]


def read_tenant(documents: list[Any]) -> tuple[list[Resource], list[str]]:
    """The file's resources, and what in it could not be read as one."""
    resources: list[Resource] = []
    said: list[str] = []
    for position, document in enumerate(documents, start=1):
        try:
            resource = Resource.model_validate(document)
        except ValidationError as error:
            said += [f"resource {position} of the file: {line}" for line in located(error)]
            continue
        if resource.kind not in REQUIRED:
            said.append(f"{resource.named} is no kind of the lakehouse's this check reads ({', '.join(REQUIRED)})")
            continue
        missing = [spelled for field, spelled in REQUIRED[resource.kind].items() if getattr(resource.spec, field) is None]
        if missing:
            said += [f"{resource.named}: spec.{field} is missing" for field in missing]
            continue
        resources.append(resource)
    return resources, said


def read_release(documents: list[Any], namespace: str) -> Release:
    """The rendered release in `namespace`: its ServiceAccounts, and its Deployments and Jobs."""
    manifests = [d for d in documents if isinstance(d, dict)]
    accounts = {Metadata.model_validate(d.get("metadata")).name for d in manifests if d.get("kind") == "ServiceAccount"}
    workloads = [Workload.model_validate(d) for d in manifests if d.get("kind") in ("Deployment", "Job")]
    return Release(namespace=namespace, accounts=accounts, workloads=workloads)


def written(release: Release) -> tuple[dict[tuple[str, str], str], list[str]]:
    """Each (warehouse id, principal) the render writes as, with what writes it; and what the render does not say."""
    found: dict[tuple[str, str], str] = {}
    for pod in release.pods("Deployment", "annotator"):
        for container in pod.containers:
            for env in container.env:
                if env.name == "ANNOTATOR_PUBLISH_WAREHOUSE" and env.value:
                    found[(env.value, release.principal(pod.account))] = "the annotator's publish"
    said = [] if found else ["the render carries no annotator Deployment naming ANNOTATOR_PUBLISH_WAREHOUSE, so what it publishes into cannot be read"]
    for pod in release.pods("Job", "demo-load"):
        loads = [c.args[c.args.index("--namespace") + 1] for c in pod.containers if "--namespace" in c.args[:-1]]
        if not loads:
            said.append("the render's demo loader Job names no --namespace, so what it writes to cannot be read")
        for namespace in loads:
            found[(namespace.split("$")[0], release.principal(pod.account))] = "the demo loader"
    return found, said


def misdeclared(tenant: list[Resource], release: Release) -> list[str]:
    """What is wrong with the file's own shape: its kinds' version, its namespace, a duplicate, a dangling reference."""
    said = [f"{r.named} is {r.api_version}, not {API_VERSION}" for r in tenant if r.api_version != API_VERSION]
    namespaces = sorted({r.metadata.namespace for r in tenant})
    if len(namespaces) != 1 or not namespaces[0]:
        said.append(f"the resources must all name one namespace, and name {namespaces}")
    elif namespaces[0] == release.namespace:
        said.append(f"the resources stand in {release.namespace}, the release's own namespace: a release never holds its own tenant")
    said += [f"{named} is declared {count} times" for named, count in Counter(r.named for r in tenant).items() if count > 1]
    for kind, what in (("LakehouseProject", "project"), ("LakehouseWarehouse", "warehouse")):
        ids = Counter(r.spec.id for r in tenant if r.kind == kind)
        said += [f"the {what} id {identifier!r} is declared by {count} resources" for identifier, count in ids.items() if count > 1]
    declared = {(r.kind, r.metadata.name) for r in tenant}
    for resource in tenant:
        said += [
            f"{resource.named} names {kind} {name!r}, which the file does not declare" for kind, name in resource.references() if (kind, name) not in declared
        ]
    return said


def overreaching(tenant: list[Resource], release: Release) -> list[str]:
    """Where the file names a pod that is not the release's, or makes a pod more than a reader or a writer."""
    said = []
    ours = release.principal("")
    for resource in tenant:
        named = [(p, "an admin") for p in resource.spec.admins] + [(p, "a member") for p in resource.spec.members]
        if resource.spec.principal is not None:
            named.append((resource.spec.principal, resource.spec.relation or ""))
        for principal, relation in named:
            if not principal.startswith(POD_PRINCIPAL):
                continue
            if not principal.startswith(ours):
                said.append(f"{resource.named} names {principal}, a ServiceAccount outside the release's namespace {release.namespace}")
            elif principal.removeprefix(ours) not in release.accounts:
                said.append(f"{resource.named} names {principal}, and the release renders no such ServiceAccount")
            if relation not in POD_RELATIONS:
                said.append(f"{resource.named} makes the pod {principal} {relation}: a pod is only ever {' or '.join(POD_RELATIONS)}")
    return said


def held(tenant: list[Resource], relation: str) -> tuple[set[tuple[str, str]], list[Resource]]:
    """Each (warehouse id, pod principal) holding `relation` on a whole warehouse, and the pods' grants of it on anything else."""
    ids = {r.metadata.name: r.spec.id for r in tenant if r.kind == "LakehouseWarehouse" and r.spec.id is not None}
    whole: set[tuple[str, str]] = set()
    other = []
    for grant in tenant:
        principal = grant.spec.principal
        if grant.kind != "LakehouseGrant" or grant.spec.relation != relation or principal is None or not principal.startswith(POD_PRINCIPAL):
            continue
        warehouse = grant.spec.target.warehouse if grant.spec.target else None
        if warehouse is not None and warehouse.name in ids:
            whole.add((ids[warehouse.name], principal))
        else:
            other.append(grant)
    return whole, other


def failures(tenant: list[Resource], release: Release) -> list[str]:
    """What the file lacks, or holds too much of, for the rendered release."""
    said = misdeclared(tenant, release) + overreaching(tenant, release)
    writes, unread = written(release)
    said += unread
    writers, elsewhere = held(tenant, "writer")
    said += [
        f"{what} writes to warehouse {warehouse!r} as {principal}, which no grant of the file gives writer there"
        for (warehouse, principal), what in writes.items()
        if (warehouse, principal) not in writers
    ]
    said += [
        f"the file gives {principal} writer on warehouse {warehouse!r}, which the release does not write to as that pod"
        for warehouse, principal in sorted(writers - writes.keys())
    ]
    said += [f"{grant.named} gives a pod writer on something other than a whole warehouse the file declares" for grant in elsewhere]
    readers, _ = held(tenant, "reader")
    for warehouse in sorted({warehouse for (warehouse, _), what in writes.items() if what == "the demo loader"}):
        for component in ("viewer", "annotator"):
            principal = release.principal_of(component)
            if principal is not None and (warehouse, principal) not in readers:
                said.append(f"the {component} ({principal}) holds no reader on warehouse {warehouse!r}, which the demo loader fills for it")
    return said


def main() -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("tenant", type=Path, help="the tenant file")
    parser.add_argument("--namespace", required=True, help="the namespace the rendered release is installed in")
    args = parser.parse_args()
    tenant, said = read_tenant([document for document in yaml.safe_load_all(args.tenant.read_text()) if document is not None])
    try:
        release = read_release(list(yaml.safe_load_all(sys.stdin)), args.namespace)
    except ValidationError as error:
        said += [f"the render: {line}" for line in located(error)]
    else:
        said += failures(tenant, release)
    for line in said:
        print(f"  {args.tenant}: {line}", file=sys.stderr)
    return 1 if said else 0


if __name__ == "__main__":
    sys.exit(main())
