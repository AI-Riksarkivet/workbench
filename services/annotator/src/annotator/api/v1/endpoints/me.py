"""Who the caller is to the workbench: the identity its navbar renders, from the workbench's own store.

The person the request's token proves, their standing in each organisation the workbench's store holds them in
(`admin` or `member`), and their working role on each project. ``estate_admin`` is whether they administer any
organisation: the workbench answers it, never a lakehouse. The app reads where a person lands from this answer alone (a
person whose only work is labeling opens on their tasks); every door still checks its own relation.
"""

from __future__ import annotations

import asyncio
from typing import Final, Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel

from annotator.api.security import AuthorizerDep, CurrentToken, SettingsDep
from annotator.people import display_name, register_person
from workbench.governed.fga import LIST_OBJECTS_MAX


router = APIRouter(tags=["identity"])


class OrgStanding(BaseModel):
    #: The organisation (the tenant its projects name).
    org: str
    role: Literal["admin", "member"]


#: A project's working roles, strongest first: the model's concentric ladder (`model.fga`) without its viewer, which an
#: organisation's member holds on every project of it and which is not work on the project.
type ProjectRole = Literal["owner", "manager", "reviewer", "annotator"]
PROJECT_ROLES: Final[tuple[ProjectRole, ...]] = ("owner", "manager", "reviewer", "annotator")


class ProjectStanding(BaseModel):
    project: str
    #: The strongest working role the person holds there, directly or as an admin of its organisation.
    role: ProjectRole


class Me(BaseModel):
    sub: str
    name: str | None = None
    email: str | None = None
    estate_admin: bool
    orgs: list[OrgStanding]
    projects: list[ProjectStanding]
    #: Whether a role's list reached OpenFGA's ListObjects maximum, so ``projects`` may leave some out.
    projects_truncated: bool


#: The one organisation an unauthenticated local stack names, so its anonymous person can create a project and label.
LOCAL_ORGANISATION: Final = "local"


@router.get("/me")
async def me(request: Request, caller: CurrentToken, authz: AuthorizerDep, settings: SettingsDep) -> Me:
    """The caller and their organisations, and the caller's name registered (`people.register_person`): the app reads
    this once each time a person signs in, which is what lets everyone else see them by name before they write.

    With authentication off — only ever with `WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED`, which the settings refuse beside
    OIDC — the person is anonymous, holds every role (authorization is off too) and administers `LOCAL_ORGANISATION`.
    An authenticated person's organisations and projects are the store's answer alone, asked about the caller and
    nobody else: six ListObjects, one per organisation relation and one per working role, all at once, however many
    projects the person is in. Each answers at most `LIST_OBJECTS_MAX` objects (measured 2026-12-08 on OpenFGA's
    default: 1001 grants list 1000, pinned by the `/me` test), and ``projects_truncated`` says when one reached it. An
    org admin's four role lists are each as long as their organisations' projects: the roles are kept for every person
    rather than skipped where the landing would not change, because `/me` answers them. The anonymous person's projects
    are none: with authorization off every role is held everywhere, and the app lands them on the datasets.
    """
    if caller is None:
        local = [OrgStanding(org=LOCAL_ORGANISATION, role="admin")] if settings.insecure_allow_unauthenticated else []
        return Me(sub="anon", estate_admin=authz is None, orgs=local, projects=[], projects_truncated=False)
    claims = caller.claims.model_extra or {}
    await register_person(request, caller)
    admin: list[str] = []
    member: list[str] = []
    projects: list[ProjectStanding] = []
    truncated = False
    if authz is not None:
        admin, member, *by_role = await asyncio.gather(
            authz.list_objects(user=caller.subject, relation="can_administer", object_type="org"),
            authz.list_objects(user=caller.subject, relation="can_list_projects", object_type="org"),
            *(authz.list_objects(user=caller.subject, relation=role, object_type="project") for role in PROJECT_ROLES),
        )
        # The roles are concentric (each holds the ones below it), so a project's strongest is the first list naming it.
        strongest: dict[str, ProjectRole] = {}
        for role, held in zip(PROJECT_ROLES, by_role, strict=True):
            for obj in held:
                strongest.setdefault(obj.removeprefix("project:"), role)
        projects = [ProjectStanding(project=project, role=role) for project, role in sorted(strongest.items())]
        truncated = any(len(held) >= LIST_OBJECTS_MAX for held in by_role)
    standing: list[OrgStanding] = [OrgStanding(org=org.removeprefix("org:"), role="admin") for org in admin]
    standing += [OrgStanding(org=org.removeprefix("org:"), role="member") for org in member if org not in admin]
    standing.sort(key=lambda s: s.org)
    return Me(
        sub=caller.subject,
        name=display_name(claims),
        email=claims.get("email") if isinstance(claims.get("email"), str) else None,
        estate_admin=bool(admin),
        orgs=standing,
        projects=projects,
        projects_truncated=truncated,
    )
