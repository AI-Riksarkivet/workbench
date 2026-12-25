"""A project's export targets and its exports to them (ADR 0039): its accepted labels written to an S3 location the
workbench was granted, as a Lance table or a Hugging Face–layout dataset, besides the lakehouse publish.

A manager names and drops the targets (``can_manage``); a publisher exports (``can_publish``), the run writing as the
annotator's own identity at the platform's store, never the person's. A target outside the deployment's declared grant is
refused when it is named and again when it is exported to, before anything is written; the store's own refusal reaches
the caller in the same words (`annotator.projects.export_store`). An export runs in its request, held under a lease on its
record; one cut short is resumed at its own door, and picks up where its table stands.
"""

from __future__ import annotations

import logging
from collections.abc import Generator
from contextlib import contextmanager
from typing import Annotated

from fastapi import APIRouter, Path, Request, status
from pydantic import BaseModel

from annotator.api.dependencies import StoreDep
from annotator.api.security import Checker, CheckerDep, CurrentSubject, lacking, require_view, unseen_project
from annotator.api.v1.responses import ExportReach
from annotator.audit_actions import AnnotatorAuditAction
from annotator.core.config import AnnotatorSettings, get_annotator_settings
from annotator.people import RECORDS_PERSON
from annotator.projects.export_store import StoreSettings
from annotator.projects.exports import export_name, export_uri, require_granted, run_export, session_for
from annotator.projects.models import AnnotationProject, ExportKind, ExportLocation, ExportTarget, ProjectExport, new_id
from annotator.projects.run_ends import EXPORTS, counted
from annotator.state.store import AnnotatorStore, ExportFenced
from workbench import signals
from workbench.exceptions import ConflictError, NotFoundError, ServiceUnavailableError
from workbench.governed.audit import AuditOutcome, audit
from workbench.signals import Bound


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/projects", tags=["annotation-projects"], dependencies=RECORDS_PERSON)

ProjectId = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]
TargetId = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]
ExportId = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]

#: The refusal every export door gives where the deployment names no store: a person's words; the setting is the
#: operator's, named in the log line beside it.
NO_STORE = "this deployment has no object store to export to"


def export_reach(settings: AnnotatorSettings) -> ExportReach:
    """Whether this deployment exports, and under which granted locations (none without a store)."""
    if settings.export_store_url is None:
        return ExportReach(store=False)
    return ExportReach(store=True, grants=list(settings.export_grants))


class TargetRequest(BaseModel):
    kind: ExportKind
    location: ExportLocation


def _store_settings(settings: AnnotatorSettings) -> StoreSettings:
    if settings.export_store_url is None or settings.export_store_token_file is None:
        logger.info("an export was refused: this deployment names no object store (ANNOTATOR_EXPORT_STORE_URL)")
        raise ConflictError(NO_STORE)
    return StoreSettings(
        url=settings.export_store_url.rstrip("/"),
        sts_url=settings.export_store_sts_url,
        region=settings.export_store_region,
        token_file=settings.export_store_token_file,
        role_arn=settings.export_store_role_arn,
        session_seconds=settings.export_store_session_seconds,
    )


async def _check(checker: Checker, subject: str, relation: str, obj: str, what: AnnotatorAuditAction) -> None:
    if not await checker(user=subject, relation=relation, obj=obj):
        audit(what, AuditOutcome.FAILURE, subject=subject, resource=obj, relation=relation)
        raise lacking(subject, relation, obj)


async def _project(store: AnnotatorStore, project_id: str) -> AnnotationProject:
    project = await store.get_project(project_id)
    if project is None:
        raise NotFoundError(unseen_project(project_id))
    return project


@router.post("/{project_id}/export-targets", status_code=status.HTTP_201_CREATED)
async def add_export_target(project_id: ProjectId, payload: TargetRequest, checker: CheckerDep, subject: CurrentSubject, store: StoreDep) -> AnnotationProject:
    """Name a place the project's accepted labels may be exported to: refused unless this deployment has a store and the
    location lies under its declared grant."""
    obj = f"project:{project_id}"
    await require_view(checker, subject, obj, unseen_project(project_id))
    await _check(checker, subject, "can_manage", obj, AnnotatorAuditAction.PROJECT_EXPORT_TARGETS)
    settings = get_annotator_settings()
    _store_settings(settings)
    require_granted(payload.location, settings.export_grants)
    project = await store.add_export_target(project_id, ExportTarget(kind=payload.kind, location=payload.location, added_by=subject))
    audit(AnnotatorAuditAction.PROJECT_EXPORT_TARGETS, AuditOutcome.SUCCESS, subject=subject, resource=obj, target=payload.location)
    return project


@router.delete("/{project_id}/export-targets/{target_id}")
async def remove_export_target(project_id: ProjectId, target_id: TargetId, checker: CheckerDep, subject: CurrentSubject, store: StoreDep) -> AnnotationProject:
    """Stop naming a target. What was exported to it stays where it was written."""
    obj = f"project:{project_id}"
    await require_view(checker, subject, obj, unseen_project(project_id))
    await _check(checker, subject, "can_manage", obj, AnnotatorAuditAction.PROJECT_EXPORT_TARGETS)
    project = await store.remove_export_target(project_id, target_id)
    audit(AnnotatorAuditAction.PROJECT_EXPORT_TARGETS, AuditOutcome.SUCCESS, subject=subject, resource=obj, removed=target_id)
    return project


@router.post("/{project_id}/export-targets/{target_id}/exports", status_code=status.HTTP_201_CREATED)
async def export_to_target(
    request: Request, project_id: ProjectId, target_id: TargetId, checker: CheckerDep, subject: CurrentSubject, store: StoreDep
) -> ProjectExport:
    """Export the project's accepted labels to one of its targets, and answer what was written where.

    The project is frozen or past it, and every item accepted or skipped, as for a publish. A failure is recorded on the
    export and answered here; the export is then resumed at its own door."""
    obj = f"project:{project_id}"
    await require_view(checker, subject, obj, unseen_project(project_id))
    await _check(checker, subject, "can_publish", obj, AnnotatorAuditAction.PROJECT_EXPORT)
    settings = get_annotator_settings()
    store_settings = _store_settings(settings)
    project = await _project(store, project_id)
    target = next((t for t in project.export_targets if t.target_id == target_id), None)
    if target is None:
        raise NotFoundError(f"project {project_id} names no export target {target_id}")
    require_granted(target.location, settings.export_grants)
    export_id, owner = new_id(), new_id()
    with _slot(request, settings.export_concurrency):
        export = await store.begin_export(
            project_id,
            target_id=target.target_id,
            export_id=export_id,
            uri=export_uri(target.kind, target.location, export_name(project, export_id)),
            started_by=subject,
            owner=owner,
            lease_seconds=settings.export_lease_seconds,
        )
        return await _run(store, project, export, store_settings, settings, owner, subject, obj)


@router.post("/{project_id}/exports/{export_id}/resume")
async def resume_export(
    request: Request, project_id: ProjectId, export_id: ExportId, checker: CheckerDep, subject: CurrentSubject, store: StoreDep
) -> ProjectExport:
    """Take a failed export, or one whose run stopped, up where its table stands."""
    obj = f"project:{project_id}"
    await require_view(checker, subject, obj, unseen_project(project_id))
    await _check(checker, subject, "can_publish", obj, AnnotatorAuditAction.PROJECT_EXPORT)
    settings = get_annotator_settings()
    store_settings = _store_settings(settings)
    project = await _project(store, project_id)
    kept = next((e for e in project.exports if e.export_id == export_id), None)
    if kept is None:
        raise NotFoundError(f"project {project_id} keeps no export {export_id}")
    require_granted(kept.location, settings.export_grants)
    owner = new_id()
    with _slot(request, settings.export_concurrency):
        export = await store.resume_export(project_id, export_id, owner=owner, lease_seconds=settings.export_lease_seconds)
        return await _run(store, project, export, store_settings, settings, owner, subject, obj)


class _Slots:
    """How many export runs this replica writes now, of at most ``ANNOTATOR_EXPORT_CONCURRENCY``. Taken and given back
    on the event loop with no await between the check and the take, so no lock is needed."""

    def __init__(self) -> None:
        self.running = 0


@contextmanager
def _slot(request: Request, limit: int) -> Generator[None]:
    """One of this replica's export slots for the length of a run, taken before the export is recorded: none free, the
    export is refused before anything is."""
    slots: _Slots | None = getattr(request.app.state, "export_slots", None)
    if slots is None:
        slots = request.app.state.export_slots = _Slots()
    if slots.running >= limit:
        raise ServiceUnavailableError(
            f"this annotator is writing {slots.running} exports already, as many as it writes at once: try again when one ends", bound=Bound.EXPORT_RUNS
        )
    slots.running += 1
    try:
        yield
    finally:
        slots.running -= 1


async def _run(
    store: AnnotatorStore,
    project: AnnotationProject,
    export: ProjectExport,
    store_settings: StoreSettings,
    settings: AnnotatorSettings,
    owner: str,
    subject: str,
    obj: str,
) -> ProjectExport:
    try:
        with signals.work("export") as span, counted(EXPORTS, span, ExportFenced):
            written = await run_export(
                store=store,
                project=project,
                export=export,
                session=session_for(store_settings, export, settings.memory.own_session()),
                owner=owner,
                batch_bytes=settings.publish_batch_bytes,
                lease_seconds=settings.export_lease_seconds,
            )
    except Exception:
        audit(AnnotatorAuditAction.PROJECT_EXPORT, AuditOutcome.FAILURE, subject=subject, resource=obj, export=export.export_id, uri=export.uri)
        raise
    audit(
        AnnotatorAuditAction.PROJECT_EXPORT,
        AuditOutcome.SUCCESS,
        subject=subject,
        resource=obj,
        export=written.export_id,
        uri=written.uri,
        rows=str(written.rows),
    )
    return written
