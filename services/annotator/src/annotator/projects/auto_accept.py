"""A project's automatic acceptance of a model's confident proposals, with a share checked by a person (ADR 0031).

Pure: no store and no request. The store runs these in the transaction that saves a draft (`AnnotatorStore._write_draft`),
the task's row locked, so a second arrival of proposals on the same item waits for the first and then finds the item no
longer claimed: it is accepted once.

**The moment** is the save that brings a model's proposals onto a claimed item, whichever surface asked the model (the
canvas's assist, the Label grid's "Ask a model"): both save the answer through the canvas's save door as `prediction`
rows. The item is accepted when, after that save, its work is the model's proposals alone and every one scored at or above
the project's threshold. A label a person drew, kept or changed on the item keeps it a person's: the item then waits for
them as ADR 0019 says.

**The draw** is fair and reproducible from what is stored: a SHA-256 of the task's id and the instant of the acceptance
(the database's clock, kept on the item as `AutoAcceptance.at`), read as a number in [0, 1). The item goes to a person's
check when it falls below the project's sample rate. Every item has its own id and instant, so the draws spread evenly,
and a person who asks a model cannot tell beforehand which of their items will be checked.
"""

from __future__ import annotations

import hashlib
from collections.abc import Sequence, Set
from datetime import datetime

from annotator.projects.issued import IssuedProposal
from annotator.projects.models import MODEL_SOURCE, NOT_A_LABEL, PROPOSED, AutoAccept, AutoAcceptance, Draft, ModelVersion, Shape


#: The bits of the digest a draw reads: a 64-bit integer over 2**64 is a number in [0, 1).
_DRAW_BITS = 64


def draw(task_id: str, at: datetime) -> float:
    """The item's draw, in [0, 1): what decides whether a person checks its automatic acceptance."""
    digest = hashlib.sha256(f"{task_id}|{at.isoformat()}".encode()).digest()
    return int.from_bytes(digest[: _DRAW_BITS // 8], "big") / 2**_DRAW_BITS


def _is_proposal(shape: Shape) -> bool:
    """A model's proposal as it answered it: no person kept, removed or changed it."""
    return shape.status == PROPOSED and (shape.source or "").startswith(MODEL_SOURCE) and not shape.edited


def accepts(setting: AutoAccept, before: Draft | None, shapes: Sequence[Shape], answered: Sequence[IssuedProposal], returning: Set[str]) -> bool:
    """Whether the save that leaves the item's work at ``shapes`` (from ``before``) accepts it with no person: the project
    has it on, the save brought a proposal that arrives (one the work did not hold, and not ``returning``), and the work
    is the model's proposals alone, untouched by any person, each scored at or above the threshold, with every proposal
    of each answer they came in (``answered``). The proposals reach here admitted against what the workbench issued
    (`annotator.projects.issued`), so a row a client only claims a model made never does.

    ``returning`` are the proposals the item held before and a person removed since (`model_proposals` records each
    from its first arrival): one a person brings back, as the canvas's undo of a removal does, is theirs to keep or
    reject again, and never takes the item past them."""
    if not setting.enabled or not shapes:
        return False
    held = {s.shape_id for s in (before.shapes if before else [])}
    if not any(_is_proposal(s) and s.shape_id not in held and s.shape_id not in returning for s in shapes):
        return False
    if not all(_is_proposal(s) and s.confidence is not None and s.confidence >= setting.threshold for s in shapes):
        return False
    # Every proposal of each answer the work holds is in it: one left out or removed is a person's choice.
    return {r.proposal_id for r in answered} <= {s.shape_id for s in shapes}


def accept(task_id: str, setting: AutoAccept, shapes: Sequence[Shape], *, asked_by: str, at: datetime) -> tuple[list[Shape], AutoAcceptance]:
    """The proposals marked accepted by their model, and the acceptance the item records, with its draw."""
    marked = [s.model_copy(update={"status": "accepted", "auto_accepted": True, "updated_at": at}) if _is_proposal(s) else s for s in shapes]
    models = sorted({(s.source or "").removeprefix(MODEL_SOURCE): s.model_version for s in shapes}.items(), key=lambda m: (m[0], m[1] or ""))
    drawn = draw(task_id, at)
    acceptance = AutoAcceptance(
        at=at,
        asked_by=asked_by,
        threshold=setting.threshold,
        sample_rate=setting.sample_rate,
        draw=drawn,
        checked=drawn < setting.sample_rate,
        models=[ModelVersion(model=model, version=version) for model, version in models],
        shape_ids=[s.shape_id for s in marked if s.auto_accepted],
    )
    return marked, acceptance


def overturned(acceptance: AutoAcceptance, shapes: Sequence[Shape], event: str) -> bool:
    """Whether a person's decision ``event`` on a checked item overturned the model: they sent it back, or a label the
    model accepted is gone, turned down, or changed by them (which clears its mark)."""
    if event == "request_changes":
        return True
    held = {s.shape_id: s for s in shapes}
    return any(sid not in held or held[sid].status in NOT_A_LABEL or not held[sid].auto_accepted for sid in acceptance.shape_ids)


def unmarked(shapes: Sequence[Shape]) -> list[Shape]:
    """The item's work once it returns to people (a manager reopened it): its labels are kept as they are, and none is
    the model's any longer, so whoever submits it next stands behind them."""
    return [s.model_copy(update={"auto_accepted": False}) if s.auto_accepted else s for s in shapes]


def returned(acceptance: AutoAcceptance, shapes: Sequence[Shape]) -> list[Shape]:
    """The item's work once a check sends it back: every label the model accepted and no person changed is the model's
    proposal again, for the annotator to keep or remove (ADR 0019)."""
    accepted = set(acceptance.shape_ids)
    return [s.model_copy(update={"status": PROPOSED, "auto_accepted": False}) if s.shape_id in accepted and s.auto_accepted else s for s in shapes]
