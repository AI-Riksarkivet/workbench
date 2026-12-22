"""Who is asking search, as whom it reads, and who decides each read.

Every route reads as the person the request's token proves, or as ``anon`` with sign-in off. A lakehouse read as the
person decides on their own token. The workbench's own OpenFGA decides for every other source, and a read of one it does
not admit the person to is refused (403) as the source is resolved, the default dataset included.

A fan-out is refused whole when it names a corpus that either of them refuses.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, Query

from search.core.config import SearchSettings, get_search_settings
from workbench.governed.deps import FgaChecker, make_auth_deps
from workbench.governed.token_exchange import LakehouseCaller
from workbench.media.deps import StateDep
from workbench.media.source_gate import admit, require_read


SettingsDep = Annotated[SearchSettings, Depends(get_search_settings)]

_deps = make_auth_deps(SettingsDep)

CurrentSubject = Annotated[str, Depends(_deps.current_subject)]
#: Allows everything with authorization off, which `GovernedMediaSettings` accepts beside a source OpenFGA decides for
#: only when sign-in is off too.
CheckerDep = Annotated[FgaChecker, Depends(_deps.get_checker)]
#: The datasets a fan-out searches (``?corpus=a&corpus=b``), or ``None`` for a search of one.
FanOut = Annotated[list[str] | None, Query(description="Fan out across these corpora, fused by RRF")]


async def _admitted_caller(caller: Annotated[LakehouseCaller, Depends(_deps.lakehouse_caller)], check: CheckerDep, state: StateDep) -> LakehouseCaller:
    return await admit(caller, state.settings.sources, check)


#: The person a read is made as, carrying the sources OpenFGA admits them to.
CallerDep = Annotated[LakehouseCaller, Depends(_admitted_caller)]


async def _reads_dataset(subject: CurrentSubject, check: CheckerDep, state: StateDep, corpus: FanOut = None) -> None:
    # Asked for every corpus of a fan-out at once, so that none is searched beside one that is refused.
    await require_read(state.settings.sources, check, subject, corpus or [])


#: The gate every search route carries. It names the person whose bucket the request counts in (`search.core.rate_limit`).
READS_DATASET = Depends(_reads_dataset)
