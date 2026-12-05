# 0041. Flows leaves the workbench (2026-12-05)

**Status:** accepted; supersedes ADR 0011, and ADR 0021's "the flows service, its tests and its store stay". Source:
the owner, 2026-12-05: "please make sure flows is all removed now than from workbench since it has nothing to do with
workbench".

## Context

Flows (model pipelines over datasets) was parked in the workbench with no screen and no deployment (ADR 0011), its
service, tests and store kept (ADR 0021). Its service moved to the private repository `AI-Riksarkivet/flows`, its
history kept by subtree split, and that repository depends on the `workbench` package pinned by commit (`d3e8c101`), so
nothing the workbench's `main` changes reaches it. The service, its image and its local-stack wiring left in
`c4b3a95b`; what the workbench still held for it was its authorization, a settings path and its place in the docs.

## Decision

- Flows is no part of the workbench: no service, no screen, no authorization, no settings and no plan here.
- The authorization model has no `flow` type and no `can_*_flow` relation on a project.
- The shared auth door (`workbench.governed.deps`) reads every service's lakehouse settings directly: every service is
  built on `GovernedMediaSettings`, and the path for a service that mixes none of them in is gone.
- Batch derivers (batch auto-label, the canvas's batch jobs, a grid's model-filled columns) are not part of the
  workbench. The canvas refuses a batch op as unsupported, as before.

## Consequences

- ADR 0011's plan (one flows area in the app, D4) and its waiting rows are void here; whatever flows builds next is
  `AI-Riksarkivet/flows`'s.
- The GitHub label `client:flows` remains on the tracker; deleting it is the owner's call.
