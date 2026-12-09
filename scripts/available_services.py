"""Check, on a rendered chart, that every service of the release stays up through a pod's loss, a drain and an upgrade.

    helm template workbench chart -n workbench <args> | uv run python scripts/available_services.py [--autoscaled <service>]

`scripts/chart-refusals.sh` runs it over the development overlay, over it with search and the viewer autoscaled, and over
a platform's values (`make chart-check`'s `CHART_STATE` and `CHART_PLATFORM`). For each
of the services (the annotator, the viewer, search, the app and derive) the render must carry:

- a Deployment of `REPLICAS` replicas, or none named where the service is `--autoscaled` (its autoscaler owns the
  count, and a rendered one would reset it at every upgrade);
- a PodDisruptionBudget selecting exactly the Deployment's pods, letting one go at a time (`maxUnavailable: 1`) and
  any that is not ready (`unhealthyPodEvictionPolicy: AlwaysAllow`), so a crash-looping pod never holds a drain up;
- the spread its pods are scheduled by: across nodes, one pod of skew, and scheduled anyway where one node is all there
  is, counted per revision (`matchLabelKeys: [pod-template-hash]`) so a rollout's new pods spread among themselves;
- a HorizontalPodAutoscaler only where `--autoscaled` names the service, from `REPLICAS` up;
- on each HTTPRoute the service is published by, a request timeout on every rule, as `ROUTE_TIMEOUTS` declares.

Each failure is printed and the exit status is 1.
"""

from __future__ import annotations

import argparse
import sys
from typing import Any, Final

import yaml


SERVICES: Final = ("annotator", "viewer", "search", "app", "derive")
REPLICAS: Final = 2
#: Each route's rules, keyed by the path a rule matches (after the method, where it matches one), and the request timeout
#: it carries. A media element holds the viewer's byte doors open for as long as it plays, so its reads (GET) of those
#: carry none (`0s`); any other method there keeps the viewer's own.
ROUTE_TIMEOUTS: Final[dict[str, dict[str, str]]] = {
    "annotator": {"*": "330s"},
    "viewer": {"/api/viewer": "180s", "GET /api/viewer/api/media": "0s", "GET /api/viewer/api/signed-media": "0s"},
    "search": {"/api/search": "130s"},
    "app": {"/": "30s"},
}


Document = dict[str, Any]


def selector(service: str) -> dict[str, str]:
    return {"app.kubernetes.io/name": "workbench", "app.kubernetes.io/instance": "workbench", "app.kubernetes.io/component": service}


def scaled(name: str, spec: Document, scaler: Document | None, *, autoscaled: bool) -> list[str]:
    """The Deployment's count and the autoscaler beside it: a count and no autoscaler, or an autoscaler and no count."""
    if not autoscaled:
        count = [] if spec.get("replicas") == REPLICAS else [f"{name}: {spec.get('replicas')} replicas, not {REPLICAS}"]
        return count + ([f"{name}: an autoscaler is rendered while it is off"] if scaler is not None else [])
    count = [f"{name}: names {spec['replicas']} replicas beside its autoscaler"] if "replicas" in spec else []
    target = {"apiVersion": "apps/v1", "kind": "Deployment", "name": name}
    if scaler is None or scaler["spec"]["scaleTargetRef"] != target or scaler["spec"]["minReplicas"] != REPLICAS:
        count.append(f"{name}: no autoscaler of its Deployment from {REPLICAS} replicas")
    return count


def disrupted(name: str, labels: dict[str, str], spec: Document, budget: Document | None) -> list[str]:
    """The disruption budget, and the spread of the Deployment's pods."""
    failures = []
    if budget is None or budget["spec"] != {"maxUnavailable": 1, "unhealthyPodEvictionPolicy": "AlwaysAllow", "selector": {"matchLabels": labels}}:
        failures.append(f"{name}: no PodDisruptionBudget letting one of its pods go at a time ({budget and budget['spec']})")
    spread = spec["template"]["spec"].get("topologySpreadConstraints")
    expected = [
        {
            "maxSkew": 1,
            "topologyKey": "kubernetes.io/hostname",
            "whenUnsatisfiable": "ScheduleAnyway",
            "labelSelector": {"matchLabels": labels},
            "matchLabelKeys": ["pod-template-hash"],
        }
    ]
    if spread != expected:
        failures.append(f"{name}: its pods are not spread across nodes as declared ({spread})")
    return failures


def _matched(match: Document) -> str:
    """A rule's match as `ROUTE_TIMEOUTS` keys it: its method and path, or its path where it matches every method."""
    path = match["path"]["value"]
    return f"{match['method']} {path}" if "method" in match else path


def timed(name: str, route: Document | None, want: dict[str, str]) -> list[str]:
    """Every rule of the route carries its request timeout, and a route with rules of its own declared has each."""
    if route is None:
        return [f"{name}: no HTTPRoute"]
    timeouts = {_matched(rule["matches"][0]): rule.get("timeouts", {}).get("request") for rule in route["spec"]["rules"]}
    failures = [f"{name}: no rule for {path}" for path in want if path != "*" and path not in timeouts]
    for path, timeout in timeouts.items():
        expected = want.get(path, want.get("*"))
        if timeout != expected:
            failures.append(f"{name}: the rule for {path} times out at {timeout}, not {expected}")
    return failures


def check(documents: list[Document], autoscaled: set[str]) -> list[str]:
    def one(kind: str, name: str) -> Document | None:
        found = [d for d in documents if d["kind"] == kind and d["metadata"]["name"] == name]
        return found[0] if len(found) == 1 else None

    failures: list[str] = []
    for service in SERVICES:
        name = f"workbench-{service}"
        deployment = one("Deployment", name)
        if deployment is None:
            failures.append(f"{name}: no Deployment")
            continue
        spec = deployment["spec"]
        failures += scaled(name, spec, one("HorizontalPodAutoscaler", name), autoscaled=service in autoscaled)
        failures += disrupted(name, selector(service), spec, one("PodDisruptionBudget", name))
        if service in ROUTE_TIMEOUTS:
            failures += timed(name, one("HTTPRoute", name), ROUTE_TIMEOUTS[service])
    return failures


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--autoscaled", action="append", default=[], choices=SERVICES, help="a service rendered with its autoscaler on")
    args = parser.parse_args()
    documents = [d for d in yaml.safe_load_all(sys.stdin) if d]
    failures = check(documents, set(args.autoscaled))
    for failure in failures:
        print(f"NOT AVAILABLE: {failure}", file=sys.stderr)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
