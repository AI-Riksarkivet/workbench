"""What waits for the caller across their projects: what the app's Home opens on.

The items open to their labeling and those waiting for their review, each project's counted by the filters its own
lists are read by (`task_query.TaskFilter`), and the publishes still running or failed of the projects they may
publish. The workbench's store names the projects, three ListObjects about the caller alone, so nothing is said of a
project they may not work on, and the counts are one statement however many projects there are.
"""

from __future__ import annotations

import asyncio
from typing import Final

from fastapi import APIRouter
from pydantic import BaseModel

from annotator.api.dependencies import StoreDep
from annotator.api.security import AuthorizerDep, CurrentSubject
from annotator.state.task_query import ProjectWaiting, UnfinishedPublish
from workbench.governed.fga import LIST_OBJECTS_MAX


router = APIRouter(prefix="/waiting", tags=["waiting"])

#: The actions Home offers, in the order their projects are listed below.
_ACTIONS: Final = ("can_annotate", "can_review", "can_publish")


class WaitingFor(BaseModel):
    """What waits for one person."""

    #: The projects with an item to label or to review, the one with the most first.
    projects: list[ProjectWaiting]
    #: The publishes running or failed.
    publishes: list[UnfinishedPublish]
    #: Whether an action's projects reached OpenFGA's ListObjects maximum, so some may be left out.
    truncated: bool = False


@router.get("")
async def waiting_for_me(store: StoreDep, authz: AuthorizerDep, subject: CurrentSubject) -> WaitingFor:
    """What waits for the caller; with authorization off, of every project."""
    if authz is None:
        projects, publishes = await store.waiting_among(subject, labels=None, reviews=None, publishes=None)
        return WaitingFor(projects=projects, publishes=publishes)
    held = await asyncio.gather(*(authz.list_objects(user=subject, relation=relation, object_type="project") for relation in _ACTIONS))
    labels, reviews, publishing = ([obj.removeprefix("project:") for obj in objects] for objects in held)
    projects, publishes = await store.waiting_among(subject, labels=labels, reviews=reviews, publishes=publishing)
    return WaitingFor(projects=projects, publishes=publishes, truncated=any(len(objects) >= LIST_OBJECTS_MAX for objects in held))
