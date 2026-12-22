"""What became of a project's model proposals, per model version (ADR 0028, ADR 0031): read, never stored.

Every proposal a save brought onto an item is a row of `model_proposals` (`annotator.state.store._record_proposals`);
what became of it is read from the item's draft as it is now, so a count is never a second truth beside the work:

- **waiting**: still a proposal nobody kept or removed;
- **kept**: a label a person kept as the model made it;
- **changed**: a label a person kept after changing it (its class, text, attributes, kind of shape, geometry, times or
  span: `Shape.edited`, recorded from the save that changed it on);
- **removed**: gone from the work, or turned down;
- **accepted automatically**: a label the project's automatic acceptance took, which no person changed since.

Beside them, the checks of automatic acceptances, from the items drawn for one (`Task.auto_acceptance`): how many a
person decided, and how many of those they overturned. A check counts for every model version whose labels it accepted.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Final

from pydantic import BaseModel


if TYPE_CHECKING:
    from psycopg import AsyncConnection


class VersionOutcome(BaseModel):
    """What became of one model version's proposals on a project, and of the checks of its automatic acceptances."""

    model: str
    version: str
    proposed: int = 0
    waiting: int = 0
    kept: int = 0
    changed: int = 0
    removed: int = 0
    accepted_automatically: int = 0
    #: Items accepted automatically and drawn for a person's check: how many wait for it, how many a person decided, and
    #: how many of those they overturned (sent back, or changed or removed a label the model accepted).
    checks_waiting: int = 0
    checked: int = 0
    overturned: int = 0
    #: ``overturned`` over ``checked``, or None before any check was decided.
    overturn_rate: float | None = None


class ModelOutcomes(BaseModel):
    """Per model version, in model and version order, what became of a project's proposals."""

    versions: list[VersionOutcome]


#: Each proposal's fate, from the item's draft as it is now: the draft's shapes unnested once per item and joined by id.
_FATES: Final = """
WITH shapes AS (
    SELECT d.task_id, s ->> 'shape_id' AS shape_id, s ->> 'status' AS status,
           coalesce((s ->> 'edited')::boolean, false) AS edited, coalesce((s ->> 'auto_accepted')::boolean, false) AS auto
    FROM drafts d JOIN tasks t USING (task_id), jsonb_array_elements(d.document -> 'shapes') AS s
    WHERE t.project_id = %(project)s
)
SELECT p.model, p.version, count(*),
       count(*) FILTER (WHERE s.status = 'prediction'),
       count(*) FILTER (WHERE s.status NOT IN ('prediction', 'rejected') AND NOT s.auto AND NOT s.edited),
       count(*) FILTER (WHERE s.status NOT IN ('prediction', 'rejected') AND NOT s.auto AND s.edited),
       count(*) FILTER (WHERE s.shape_id IS NULL OR s.status = 'rejected'),
       count(*) FILTER (WHERE s.status NOT IN ('prediction', 'rejected') AND s.auto)
FROM model_proposals p LEFT JOIN shapes s ON s.task_id = p.task_id AND s.shape_id = p.shape_id
WHERE p.project_id = %(project)s
GROUP BY p.model, p.version
"""

#: The checks of the project's automatic acceptances, per model version their labels came from.
_CHECKS: Final = """
SELECT m ->> 'model', coalesce(m ->> 'version', ''),
       count(*) FILTER (WHERE coalesce(jsonb_typeof(t.document #> '{auto_acceptance,check}'), 'null') = 'null'
                          AND coalesce(jsonb_typeof(t.document #> '{auto_acceptance,closed_at}'), 'null') = 'null'),
       count(*) FILTER (WHERE jsonb_typeof(t.document #> '{auto_acceptance,check}') = 'object'),
       count(*) FILTER (WHERE (t.document #>> '{auto_acceptance,check,overturned}')::boolean)
FROM tasks t, jsonb_array_elements(t.document #> '{auto_acceptance,models}') AS m
WHERE t.project_id = %(project)s AND (t.document #>> '{auto_acceptance,checked}')::boolean
GROUP BY 1, 2
"""


async def model_outcomes(conn: AsyncConnection[tuple[Any, ...]], project_id: str) -> ModelOutcomes:
    """What became of the project's proposals and checks, per model version."""
    by_version: dict[tuple[str, str], VersionOutcome] = {}
    for model, version, proposed, waiting, kept, changed, removed, auto in await (await conn.execute(_FATES, {"project": project_id})).fetchall():
        by_version[(model, version)] = VersionOutcome(
            model=model, version=version, proposed=proposed, waiting=waiting, kept=kept, changed=changed, removed=removed, accepted_automatically=auto
        )
    for model, version, waiting, checked, overturned in await (await conn.execute(_CHECKS, {"project": project_id})).fetchall():
        outcome = by_version.setdefault((model, version), VersionOutcome(model=model, version=version))
        outcome.checks_waiting, outcome.checked, outcome.overturned = int(waiting), int(checked), int(overturned)
        outcome.overturn_rate = overturned / checked if checked else None
    return ModelOutcomes(versions=[by_version[key] for key in sorted(by_version)])
