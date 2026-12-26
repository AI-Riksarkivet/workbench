# 0044. The lakehouse declares the workbench's access; the workbench's release declares nothing there and only asks (2026-12-11)

**Status:** accepted; amends ADR 0038 ("the workbench's values grant its service identity `writer` there"). Source: the
owner, 2026-12-11, relayed by the Sjöbod session and confirmed to the workbench's session the same day, on the row WB-180
(#100): "This operator is for the lakehouse and has nothing to do with the workbench"; "The lakehouse declares it";
and, asked where the declaration lives given Sjöbod's rule that no file the lakehouse owns names a client, "the best
practice, most cloud native one". Supersedes the row #99, which had the Sjöbod operator watch the workbench's namespace.

## Context

The workbench's chart rendered its own tenant in a Sjöbod lakehouse as the Sjöbod operator's resources
(`sjobod.dev/v1alpha1`: the project `workbench`, the warehouses `annotations` and `workbench-demo`, eight grants) into the
release's own namespace (`lakehouseTenant`), and `deploy/operator-client.yaml` asked Sjöbod's operator install to watch
that namespace and admit it to those ids (#99). So the release that runs the pods also wrote the grants those pods
hold, and the lakehouse's operator was configured from the workbench's repository.

Three constraints met: Sjöbod's operator install takes no workbench values (the owner); no file the lakehouse owns names
a client (Sjöbod's rule, checked by its `scripts/lakehouse_names_no_client.py`), so Sjöbod's own tenant files cannot name
the workbench; and a client must not grant itself access.

## Decision

- **The workbench's chart declares nothing in a lakehouse.** It renders no `sjobod.dev` resource and has no value for
  one; `make chart-check` holds the development overlay's and a platform's render to that.
- **Sjöbod's operator is handed nothing of the workbench's.** `deploy/operator-client.yaml` is gone, and the operator
  watches no namespace of the workbench's.
- **What the workbench needs is stated once, as a list** (`docs/DEPLOY.md` § What the workbench needs from a lakehouse):
  a project with a person as its admin, the publish warehouse and the annotator's `writer` on it, `reader` for the
  annotator and the viewer on each warehouse whose datasets are labelled or shown, and, in development, the demo's
  warehouse, its loader's `writer` and the development people's `reader`. Each pod is named as the lakehouse names its
  projected token, `kubernetes~system:serviceaccount:<namespace>:<release>-<account>`.
- **On the development estate the claim is one manifest in the workbench's `deploy/`**, `deploy/lakehouse-tenant.yaml`,
  of the family of `dex-client.yaml`, `lakehouse-client.yaml` and `openbao-client.yaml`: what the workbench asks of the
  estate, which the estate's administrator admits by applying it with Sjöbod's own `make k3s-tenants`, into the namespace
  the operator already declares the estate's tenants from. The workbench's release never applies it.
- **On a platform the same claims live in the estate's GitOps repository**, written from the list, in neither
  product's chart.
- `make chart-check` holds the file to the release it is asked for (`scripts/lakehouse_tenant.py`): only the release's
  own pods, each exactly the warehouses it writes and reads, a pod never more than a reader or a writer, and never in
  the release's own namespace.

## Consequences

- GitOps: the lakehouse's access is declared in one place per estate, the estate's own, and reconciled by the
  lakehouse's operator; a workbench release is the same objects whether or not a lakehouse stands beside it.
- Cloud native: the operator is a platform service the workbench names nothing of; the claim is plain Kubernetes
  resources of the platform's kinds.
- Lance-namespace-idiomatic: unchanged. The workbench reaches the lakehouse only through the catalog's published doors.
- Zero trust: the release holds no right to write its own grants, and removing the release removes no grant. The other
  side of that: the grants name ServiceAccounts by name and outlive them, so retiring a deployment includes the
  estate's administrator deleting its claim.
- The chart can no longer refuse, at render, a publish warehouse or a demo namespace no grant covers. On the
  development estate the check of the file against the render stands in for it; on a platform a missing grant is the
  lakehouse's refusal at the first write, which the publish and the demo loader both name.
- A first install applies the claim before the release, or the demo loader waits out `demo.lakehouse.waitSeconds` and
  fails.
- ADR 0038's decision stands except for who declares the publish warehouse and the annotator's `writer` on it: the
  lakehouse's administrator, not the workbench's values.

## Considered options

- **The chart renders the operator's resources into its own namespace, and the operator watches it** (#99, as built
  until this record). GitOps: met, the release declared them. Zero trust: broken, the release that runs the pods
  writes their grants, bounded only by the operator's per-namespace id list. Cloud native: broken, a platform service
  is configured from a client's repository. Ruled out by the owner.
- **A tenant file in Sjöbod's repository names the workbench.** GitOps and zero trust: met. It breaks Sjöbod's rule that no
  file the lakehouse owns names a client, so the lakehouse would change whenever a client does. Rejected.
