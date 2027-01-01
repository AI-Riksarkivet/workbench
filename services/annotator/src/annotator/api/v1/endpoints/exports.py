"""A project's export targets and its exports to them (ADR 0039): its accepted labels written to an S3 location the
workbench was granted, as a Lance table or a Hugging Face–layout dataset, besides the lakehouse publish.

A manager names and drops the targets (``can_manage``); a publisher exports (``can_publish``), the run writing as the
annotator's own identity at the platform's store, never the person's. A target outside the deployment's declared grant is
refused when it is named and again when it is exported to, before anything is written; the store's own refusal reaches
the export's record in the same words (`annotator.projects.export_store`). An export is recorded here and written after the
answer, by whichever replica's runner takes it up (`annotator.projects.runner`), so its door answers 202 with the record and
the project's read says how far it came; one that failed goes on at its own door from where its table stands.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Path, status
from pydantic import BaseModel

from annotator.api.dependencies import RunnerDep, StoreDep
from annotator.api.security import Checker, CheckerDep, CurrentSubject, lacking, require_view, unseen_project
from annotator.api.v1.responses import ExportReach, ExportRecord
from annotator.audit_actions import AnnotatorAuditAction
from annotator.core.config import AnnotatorSettings, get_annotator_settings
from annotator.people import RECORDS_PERSON
from annotator.projects.exports import export_name, export_uri, require_granted
from annotator.projects.models import AnnotationProject, ExportKind, ExportLocation, ExportTarget, ProjectExport, new_id
from annotator.projects.runner import Runner, store_settings
from annotator.state.store import EXPORT_GONE, TARGET_GONE, AnnotatorStore
from workbench.exceptions import NotFoundError
from workbench.governed.audit import AuditOutcome, audit


router = APIRouter(prefix="/projects", tags=["annotation-projects"], dependencies=RECORDS_PERSON)

ProjectId = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]
TargetId = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]
ExportId = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]


def export_reach(settings: AnnotatorSettings) -> ExportReach:
    """Whether this deployment exports, and under which granted locations (none without a store)."""
    if settings.export_store_url is None:
        return ExportReach(store=False)
    return ExportReach(store=True, grants=list(settings.export_grants))


class TargetRequest(BaseModel):
    kind: ExportKind
    location: ExportLocation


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
    store_settings(settings)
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


@router.post("/{project_id}/export-targets/{target_id}/exports", status_code=status.HTTP_202_ACCEPTED)
async def export_to_target(
    project_id: ProjectId, target_id: TargetId, checker: CheckerDep, subject: CurrentSubject, store: StoreDep, runner: RunnerDep
) -> ExportRecord:
    """Record an export of the project's accepted labels to one of its targets, and answer it before it is written.

    The project is frozen or past it, and every item accepted or skipped, as for a publish. What becomes of it is on its
    record, among the project's exports: written, or failed with the reason."""
    obj = f"project:{project_id}"
    await require_view(checker, subject, obj, unseen_project(project_id))
    await _check(checker, subject, "can_publish", obj, AnnotatorAuditAction.PROJECT_EXPORT)
    settings = get_annotator_settings()
    store_settings(settings)
    project = await _project(store, project_id)
    target = next((t for t in project.export_targets if t.target_id == target_id), None)
    if target is None:
        raise NotFoundError(TARGET_GONE)
    require_granted(target.location, settings.export_grants)
    export_id = new_id()
    export = await store.begin_export(
        project_id,
        target_id=target.target_id,
        export_id=export_id,
        uri=export_uri(target.kind, target.location, export_name(project, export_id)),
        started_by=subject,
    )
    return _taken_up(export, runner, subject, obj)


@router.post("/{project_id}/exports/{export_id}/resume", status_code=status.HTTP_202_ACCEPTED)
async def resume_export(
    project_id: ProjectId, export_id: ExportId, checker: CheckerDep, subject: CurrentSubject, store: StoreDep, runner: RunnerDep
) -> ExportRecord:
    """Have a failed export go on from where its table stands."""
    obj = f"project:{project_id}"
    await require_view(checker, subject, obj, unseen_project(project_id))
    await _check(checker, subject, "can_publish", obj, AnnotatorAuditAction.PROJECT_EXPORT)
    settings = get_annotator_settings()
    store_settings(settings)
    await _project(store, project_id)
    kept = next((e for e in await store.exports_of(project_id) if e.export_id == export_id), None)
    if kept is None:
        raise NotFoundError(EXPORT_GONE)
    require_granted(kept.location, settings.export_grants)
    return _taken_up(await store.resume_export(project_id, export_id, subject), runner, subject, obj)


def _taken_up(export: ProjectExport, runner: Runner, subject: str, obj: str) -> ExportRecord:
    """The recorded export, handed to this replica's runner; the run says on the audit trail how it ended."""
    runner.spawn_export(export.export_id)
    audit(AnnotatorAuditAction.PROJECT_EXPORT_START, AuditOutcome.SUCCESS, subject=subject, resource=obj, export=export.export_id, uri=export.uri)
    return ExportRecord.of(export)
