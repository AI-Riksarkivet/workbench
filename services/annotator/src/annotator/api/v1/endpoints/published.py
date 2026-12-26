"""Which tables the labels of a dataset's items were published to, by the annotator's own record.

A lakehouse's lineage names the tables a publish wrote from a dataset's, and the viewer asks it. Items of any other source
are in no lineage, and neither is one of the lakehouse's that was sent with no version of its table
(`annotator.projects.publish.publish_inputs`). So the app asks here for every dataset. This names the tables to a reader
of the dataset and of the project: whether they may read the labels in one is the lakehouse's to say, when the viewer
opens it as them (`viewer.services.published_labels`).

A label says who accepted it by their principal, so the kept names of the people who worked on those projects' items are
answered beside the tables (`annotator.people`): the reader may view each project, whose pages show them the same names.
"""

from __future__ import annotations

from typing import Annotated, Final

from fastapi import APIRouter, Query
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from annotator.api.dependencies import StoreDep
from annotator.api.security import AuthorizerDep, CallerDep, CurrentSubject
from annotator.people import RECORDS_PERSON
from workbench.media.deps import StateDep
from workbench.media.state import dataset_handle
from workbench.sources import SOURCE_SEPARATOR


router = APIRouter(prefix="/published", tags=["published"], dependencies=RECORDS_PERSON)

#: The most tables answered, those published last (what the viewer's list takes, `viewer.services.published_labels.MOST_NAMED`).
MAX_TABLES: Final = 32


class PublishedTables(BaseModel):
    """The lakehouse tables labels of a dataset's items were published to, by qualified name, the latest published first."""

    tables: list[str]
    #: Whether more were published than are answered.
    more: bool = False
    #: The kept names of who held, submitted or reviewed the items of the projects these tables are from, by principal.
    people: dict[str, str] = {}


@router.get("")
async def published_from(
    dataset: Annotated[str, Query(min_length=1, max_length=512)],
    caller: CallerDep,
    state: StateDep,
    store: StoreDep,
    authz: AuthorizerDep,
    subject: CurrentSubject,
) -> PublishedTables:
    """The tables projects the caller may view published labels of ``dataset``'s items to; 403 or 404 as a read of the
    dataset answers."""
    handle = await run_in_threadpool(dataset_handle, state, dataset, caller)
    lakehouse = state.settings.sources.lakehouse
    if lakehouse is None:
        return PublishedTables(tables=[])
    seen = None
    if authz is not None:
        held = await authz.list_objects(user=subject, relation="can_view", object_type="project")
        seen = [obj.removeprefix("project:") for obj in held]
    found = await store.published_from(handle.id, default=state.settings.default_dataset, among=seen, limit=MAX_TABLES + 1)
    named = found[:MAX_TABLES]
    return PublishedTables(
        tables=[f"{lakehouse.name}{SOURCE_SEPARATOR}{table}" for _, table in named],
        more=len(found) > MAX_TABLES,
        people=await store.names_of_workers([project_id for project_id, _ in named]),
    )
