"""The search routes: by query string, and by form with a picture.

Its filters are the viewer's own, each a column, an operator and a value in the query string
(`workbench.lancekit.row_filters`). They narrow what is ranked: a request with no words and no picture finds nothing.
"""

import logging
import threading
from collections.abc import Callable, Generator, Mapping
from contextlib import contextmanager
from copy import copy
from functools import cache, partial
from typing import Annotated

import pyarrow as pa
from fastapi import APIRouter, Depends, File, Form, Query, Request, Response, UploadFile
from pydantic import BaseModel, ConfigDict
from pydantic import ValidationError as PydanticValidationError

from search.api.dependencies import EmbedderFactoryDep, RerankerFactoryDep, ScanSlotsDep, StateDep
from search.api.security import READS_DATASET, CallerDep, FanOut
from search.core.rate_limit import SEARCH_LIMIT, SEARCH_SCOPE, limiter
from search.services.answer_keys import search_key
from search.services.encoders.base import Deadline
from search.services.filters import search_in_words
from search.services.fuse import reciprocal_rank_fusion
from search.services.service import plan_search, run_search
from search.services.spec import MAX_QUERY_CHARS, PostSearchSpec, SearchMode, SearchSpec
from workbench.arrow_answers import arrow_answer
from workbench.build_slots import CallerGone, in_turn
from workbench.exceptions import DomainError, UnprocessableError, ValidationError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.answers import UNKEPT, AnswerKey, IfNoneMatch, compacted, merged, not_modified, table_bytes
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked
from workbench.lancekit.registry import DatasetHandle
from workbench.lancekit.row_filters import FiltersParam, RowFilter
from workbench.media.read_route import ReadRoute
from workbench.media.state import AppState, dataset_handle
from workbench.refused_fields import refused_in_words


logger = logging.getLogger(__name__)


router = APIRouter(prefix="/api", tags=["search"], route_class=ReadRoute)

#: The largest picture a search takes: under `MediaSettings.max_body_bytes`, so that a refusal can name this limit.
_MAX_IMAGE_BYTES = 25 * 1024 * 1024


class _Hits(BaseModel):
    """A search's hits, and the key they are kept and tagged under (``None``: neither kept nor tagged)."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    rows: pa.Table
    key: AnswerKey | None = None


def _search_key(state: AppState, handle: DatasetHandle, spec: SearchSpec, filters: tuple[RowFilter, ...], image_bytes: bytes | None) -> AnswerKey | None:
    return search_key(state.settings, handle, spec, filters, image_bytes)


class _Searching:
    """What a search route asks with: the pod's state, its model clients and its slots, and when nobody waits any more."""

    def __init__(self, request: Request, state: StateDep, get_embedder: EmbedderFactoryDep, get_reranker: RerankerFactoryDep, slots: ScanSlotsDep) -> None:
        self._gone = request.is_disconnected
        self._get_embedder, self._get_reranker, self._slots = get_embedder, get_reranker, slots
        self.state = state
        #: What the search reads, its tables' opens among it, whichever datasets it searches.
        self.timed = state.searches.of("this search")

    async def read[T](self, step: Callable[[], T]) -> T:
        """A step of what the search reads, run in a thread within its time."""
        return await self.timed.run(step, self._gone)

    def one(
        self, handle: DatasetHandle, spec: SearchSpec, filters: tuple[RowFilter, ...], image_bytes: bytes | None = None
    ) -> Callable[[threading.Event | None], pa.Table]:
        """One search of one dataset, to be run in a thread: run again, as a search that found the slot taken is
        (`workbench.build_slots.in_turn`), it does not ask the embedding server again."""
        plan = cache(
            lambda: plan_search(
                handle,
                get_embedder=self._get_embedder,
                spec=spec,
                filters=filters,
                image_bytes=image_bytes,
                deadline=Deadline(self.state.settings.models_deadline_seconds),
                timed=self.timed,
            )
        )
        return lambda stop: compacted(run_search(plan(), get_reranker=self._get_reranker, slots=self._slots, timed=self.timed, stop=stop))

    async def hits(self, key: AnswerKey | None, run: Callable[[threading.Event | None], pa.Table]) -> pa.Table:
        """What ``run`` finds, kept under ``key`` or searched now, and ended once nobody waits."""

        async def ask() -> pa.Table:
            return await in_turn(lambda: self.state.answers.get_or_build_async(key, run, table_bytes, gone=self._gone), self._gone)

        return await self.timed.shared(ask, apart=self.state.settings.models_deadline_seconds)


_SearchingDep = Annotated[_Searching, Depends()]


def _answered(hits: _Hits, if_none_match: str | None) -> Response:
    """The hits as one Arrow IPC stream, or a ``304`` where the browser already holds them."""
    if (unchanged := not_modified(hits.key, if_none_match)) is not None:
        return unchanged
    return arrow_answer(hits.rows, headers=hits.key.headers if hits.key is not None else UNKEPT)


def _known_revision(request: Request) -> int | None:
    """The revision of the dataset's description that the caller has seen saved, from ``?descriptor_revision=``.

    The registry reads the description again where it holds an older one. Anything but a positive integer names none.
    """
    named = request.query_params.get("descriptor_revision", "")
    return int(named) if named.isdigit() and 0 < int(named) < 2**62 else None


def _checked[Spec: SearchSpec](model: type[Spec], asked_for: Mapping[str, object]) -> Spec:
    """``asked_for`` as a search.

    Raises:
        ValidationError: A parameter has the wrong type, or a text is too long.
    """
    try:
        return model.model_validate(asked_for)
    except PydanticValidationError as exc:
        wrong = [
            f"the text to search for is longer than {MAX_QUERY_CHARS} characters" if e["type"] == "string_too_long" else refused_in_words([e])
            for e in exc.errors()
        ]
        raise ValidationError("; ".join(wrong)) from exc


def _spec_from_query(request: Request) -> SearchSpec:
    """The search the query string asks for.

    Read here by hand, since FastAPI (0.140.13) takes a query model apart into its fields only where the model is the
    route's one query parameter, and this route has two more.
    """
    return _checked(SearchSpec, dict(request.query_params))


@router.get("/search", dependencies=[READS_DATASET])
@limiter.shared_limit(SEARCH_LIMIT, scope=SEARCH_SCOPE)
async def search_get(
    caller: CallerDep,
    request: Request,
    searching: _SearchingDep,
    corpus: FanOut = None,
    filters: FiltersParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Answer the hits as one Arrow IPC stream, best first, with a tag that holds until a table read is written again. A
    filtered search is judged before it runs, ranks in the pod's scan slot, or is answered 503 with Retry-After, and ends
    once nobody waits."""
    spec, wanted = _spec_from_query(request), RowFilter.parse(filters)
    if corpus is not None:
        if at:
            raise UnprocessableError("at= names the versions of one dataset's tables, and a fan-out over corpora reads each at its latest")
        if not corpus or (not spec.q and not spec.q_vec):
            return _answered(_Hits(rows=pa.table({})), if_none_match)
        key, run = await searching.read(lambda: _fused_search(searching, corpus, spec, wanted, caller))
    else:
        state = searching.state

        def opened() -> tuple[DatasetHandle, AnswerKey | None]:
            handle = dataset_handle(state, spec.dataset, caller, known_revision=_known_revision(request), at=at)
            return handle, _search_key(state, handle, spec, wanted, None) if spec.q or spec.q_vec else None

        handle, key = await searching.read(opened)
        if not spec.q and not spec.q_vec:
            return _answered(_Hits(rows=pa.table({})), if_none_match)
        run = searching.one(handle, spec, wanted)
    asked(*search_in_words(spec, wanted))
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    return _answered(_Hits(rows=await searching.hits(key, run), key=key), if_none_match)


@contextmanager
def _of(dataset_id: str) -> Generator[None]:
    """Name the dataset in what it refuses or fails with, for an answer that several datasets have a part in."""
    try:
        yield
    except DomainError as exc:
        # A copy, since every request that waited for one kept search is raised the same exception.
        named = copy(exc)
        named.detail = f"{dataset_id}: {exc.detail}"
        raise named from exc.__cause__


def _fused_search(
    searching: _Searching, corpora: list[str], spec: SearchSpec, filters: tuple[RowFilter, ...], caller: LakehouseCaller
) -> tuple[AnswerKey | None, Callable[[threading.Event | None], pa.Table]]:
    """The key of a search of several datasets, and what runs it: it searches them one after another, and fuses their hits
    by rank.

    Each is searched with the same filters, so one that lacks a column of theirs refuses the search. One that declares no search is left out. One that refuses the
    search, or fails, makes the whole answer that refusal or failure, since hits that lack a dataset look complete. The
    fused hits are kept and tagged only where the hits of every dataset read may be.
    """
    state = searching.state
    corpora_read: dict[str, tuple[DatasetHandle, AnswerKey | None, Callable[[threading.Event | None], pa.Table]]] = {}
    for dataset_id in dict.fromkeys(corpora):
        with _of(dataset_id):
            handle = dataset_handle(state, dataset_id, caller)
            declared = handle.described().declared
            if declared is None or declared.search is None:
                logger.info("fan-out: corpus %s declares no search", dataset_id)
                continue
            corpora_read[dataset_id] = (handle, _search_key(state, handle, spec, filters, None), searching.one(handle, spec, filters))
    keys = {dataset_id: key for dataset_id, (_, key, _) in corpora_read.items() if key is not None}
    fused_key = merged(keys, "fused", spec.n) if corpora_read and len(keys) == len(corpora_read) else None

    def fuse(stop: threading.Event | None) -> pa.Table:
        ranked: list[pa.Table] = []
        key_fields: list[str] = []
        for dataset_id, (handle, key, run) in corpora_read.items():
            if stop is not None and stop.is_set():
                raise CallerGone("nobody waits for this search")
            with _of(dataset_id):
                # Never told to stop: another fused search may wait for this dataset's hits.
                hits = state.answers.get_or_build(key, partial(run, None), table_bytes)
            if hits.num_rows:
                # Each dataset names its own key fields, which the others may lack.
                key_fields = list(dict.fromkeys([*key_fields, *handle.declared.identity.key_fields]))
            ranked.append(hits)
        if not key_fields:
            return pa.table({})
        return compacted(reciprocal_rank_fusion(ranked, key_fields=key_fields, limit=spec.n))

    return fused_key, fuse


def _post_spec(
    q: Annotated[str, Form()] = "",
    n: Annotated[int, Form()] = 20,
    mode: Annotated[str, Form()] = SearchMode.HYBRID.value,
    rerank: Annotated[bool, Form()] = False,
    rerank_n: Annotated[int, Form()] = 20,
    weight: Annotated[float | None, Form()] = None,
    fuzziness: Annotated[int, Form()] = 0,
    phrase: Annotated[bool, Form()] = False,
    q_vec: Annotated[str, Form()] = "",
) -> PostSearchSpec:
    """The search the form's fields ask for.

    They are listed one by one because beside a file FastAPI (0.140.13) expects a form model whole, in one field.
    """
    return _checked(
        PostSearchSpec,
        {
            "q": q,
            "n": n,
            "mode": mode,
            "rerank": rerank,
            "rerank_n": rerank_n,
            "weight": weight,
            "fuzziness": fuzziness,
            "phrase": phrase,
            "q_vec": q_vec,
        },
    )


@router.post("/search", dependencies=[READS_DATASET])
@limiter.shared_limit(SEARCH_LIMIT, scope=SEARCH_SCOPE)
async def search_post(
    caller: CallerDep,
    request: Request,
    searching: _SearchingDep,
    spec: Annotated[PostSearchSpec, Depends(_post_spec)],
    image: Annotated[UploadFile | None, File()] = None,
    dataset: Annotated[str | None, Query(description="Dataset id (the configured default when omitted)")] = None,
    table: Annotated[str | None, Query(description="Searchable table name (the corpus default when omitted)")] = None,
    filters: FiltersParam = None,
    at: AtParam = None,
) -> Response:
    """Answer the hits for a form, which may carry a picture, as one Arrow IPC stream with no tag."""
    image_bytes = None
    if image is not None:
        # From its start, since a read made once more (`ReadRoute`) reads it again.
        await image.seek(0)
        # An empty file is no picture. One byte past the limit is enough to refuse by.
        image_bytes = await image.read(_MAX_IMAGE_BYTES + 1) or None
        if image_bytes is not None and len(image_bytes) > _MAX_IMAGE_BYTES:
            raise ValidationError(f"image upload exceeds {_MAX_IMAGE_BYTES // (1024 * 1024)} MB")
    wanted = RowFilter.parse(filters)
    # The table and the filters are named in the query string, and the rest of the search in the form.
    spec = spec.model_copy(update={"table": table})

    def opened() -> tuple[DatasetHandle, AnswerKey | None]:
        handle = dataset_handle(searching.state, dataset, caller, known_revision=_known_revision(request), at=at)
        return handle, _search_key(searching.state, handle, spec, wanted, image_bytes) if spec.q or spec.q_vec or image_bytes else None

    handle, key = await searching.read(opened)
    if not spec.q and not spec.q_vec and not image_bytes:
        return arrow_answer(pa.table({}))
    asked(*search_in_words(spec, wanted), "with a picture" if image_bytes else None)
    return arrow_answer(await searching.hits(key, searching.one(handle, spec, wanted, image_bytes)), headers=UNKEPT)
