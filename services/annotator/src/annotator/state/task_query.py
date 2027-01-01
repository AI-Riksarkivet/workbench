"""The data manager's read of a project's items: filtered, counted, sorted and paged in Postgres.

A project accumulates an item per sent row per replica for its whole life, so a page of it is read the way a table is,
never by reading every item into the browser: the filters below are SQL over the narrow columns `schema.sql` generates
from each task's document, the order is stable (the chosen key, then the order items were sent in), and a page is a bounded offset into
it. Every number one answer carries (the page, how many match, the count per state, where one item sits) is read in
ONE repeatable-read snapshot, so a page and its counts never disagree with one another.

A claim past its expiry is unassigned here as everywhere (`task_states`): the state and assignee filtered and sorted on
are the ones a reader sees.

Values are bound as parameters; a column or a direction is chosen from the closed enums below, never from the request.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable
from enum import StrEnum
from typing import Any, Final

from psycopg import AsyncConnection, sql
from pydantic import AwareDatetime, BaseModel, Field

from annotator.judgement import Judgement
from annotator.projects.models import ProjectState, SampleReason, SamplingStrategy, TaskState
from annotator.sampling import ItemSampling, Novelty, Sampling


type Connection = AsyncConnection[tuple[Any, ...]]

#: The project's datasets, read as a loose index scan of `tasks_by_dataset`: one probe per distinct dataset, however many
#: items each holds (a plain DISTINCT reads an entry per item).
_DATASETS: Final = (
    "WITH RECURSIVE found AS ("
    " (SELECT dataset FROM tasks WHERE project_id = %(project)s AND dataset IS NOT NULL ORDER BY dataset LIMIT 1)"
    " UNION ALL"
    " SELECT (SELECT t.dataset FROM tasks t WHERE t.project_id = %(project)s AND t.dataset > found.dataset ORDER BY t.dataset LIMIT 1)"
    " FROM found WHERE found.dataset IS NOT NULL"
    ") SELECT dataset FROM found WHERE dataset IS NOT NULL LIMIT %(limit)s"
)

#: The deepest offset a listing reads at: past it a person narrows the filter rather than pages. A project's items are
#: an index scan on (project, task id) away, so the bound is on what an answer may cost, not on what a project may hold.
MAX_OFFSET: Final = 100_000
#: The most datasets one answer names for the filter by dataset.
MAX_DATASETS: Final = 200
#: The longest value a text filter takes (a principal, a class name, a dataset id, a group id).
MAX_FILTER: Final = 512
#: The most items a listing is narrowed to by their ids, as many as its largest page holds.
MAX_NAMED_TASKS: Final = 200
#: The most units a listing is narrowed to by `Near`, as many as a find-similar asks of its dataset.
MAX_NEAR: Final = 200


class TaskSort(StrEnum):
    """What a listing is ordered by. `item` is the order items were sent in (`_SENT_ORDER`)."""

    ITEM = "item"
    STATE = "state"
    ASSIGNEE = "assignee"
    SENT = "sent"
    UPDATED = "updated"
    SUBMITTED = "submitted"
    REVIEWED = "reviewed"
    #: What a judge said of each item's submission (ADR 0026): the flagged first, then those no judge has read, then
    #: those it found nothing in; within each, the longest waiting first.
    JUDGE = "judge"
    #: The project's sampling strategy (ADR 0034): under `least_sure` the items its sampling model is least sure about
    #: first, then those it proposed nothing on, then those it has not scored; under `least_alike` the items least like
    #: the labelled ones first, then those not measured; under `mix` the two orders interleaved, doubt's first. Items
    #: with nothing to order by, and every item while sampling is off, are in item order.
    SAMPLING = "sampling"


class SortOrder(StrEnum):
    ASC = "asc"
    DESC = "desc"


class DateField(StrEnum):
    """Which of an item's instants a date range filters: when it was sent, last moved, submitted or reviewed."""

    SENT = "sent"
    UPDATED = "updated"
    SUBMITTED = "submitted"
    REVIEWED = "reviewed"


#: The work order a person reads states in: what waits for someone first, what is finished last.
STATE_ORDER: Final = (
    TaskState.UNASSIGNED,
    TaskState.CLAIMED,
    TaskState.CHANGES_REQUESTED,
    TaskState.IN_REVIEW,
    TaskState.ACCEPTED,
    TaskState.SKIPPED,
)

#: The order items were sent in: the instant of their send, then their ids, which a send mints in its own order
#: (`models.sent_id`). An item stored before sends were stamped is older than any that names one. Within a send whose
#: ids were minted at random (an earlier release's), or whose sender named them, the id alone decides.
_SENT_ORDER: Final = sql.SQL("sent_at ASC NULLS FIRST, task_id ASC")
_SENT_ORDER_TURNED: Final = sql.SQL("sent_at DESC NULLS LAST, task_id DESC")

_SORT_KEY: Final = {
    TaskSort.STATE: sql.SQL("array_position({}::text[], state)").format(sql.Literal([str(s) for s in STATE_ORDER])),
    TaskSort.ASSIGNEE: sql.SQL("assignee"),
    TaskSort.SENT: sql.SQL("sent_at"),
    TaskSort.UPDATED: sql.SQL("updated_at"),
    TaskSort.SUBMITTED: sql.SQL("submitted_at"),
    TaskSort.REVIEWED: sql.SQL("reviewed_at"),
}
_DATE_COLUMN: Final = {
    DateField.SENT: sql.SQL("sent_at"),
    DateField.UPDATED: sql.SQL("updated_at"),
    DateField.SUBMITTED: sql.SQL("submitted_at"),
    DateField.REVIEWED: sql.SQL("reviewed_at"),
}

#: The model the project samples by now: a score another model gave reads as none.
_SAMPLED_BY: Final = "(SELECT p.document ->> 'sampling_model' FROM projects p WHERE p.project_id = {project})"

#: A project's items as a reader sees them, one row each: a lapsed claim is unassigned and held by nobody. The clock is
#: the transaction's (`now()`, the start of the snapshot every number of one answer is read in), which is STABLE: a
#: volatile clock would make Postgres materialise this whole subquery for each statement rather than fold the filter,
#: the order and the limit into it, and so read the project's every row for a page of 25.
_ITEMS: Final = sql.SQL(
    "SELECT t.task_id, t.project_id, t.replica_of, "
    "CASE WHEN t.state = 'claimed' AND t.lease_expires_at <= now() THEN 'unassigned' ELSE t.state END AS state, "
    "CASE WHEN t.state = 'claimed' AND t.lease_expires_at <= now() THEN NULL ELSE t.assignee END AS assignee, "
    "t.dataset, t.item_table, t.unit, t.submitted_by, t.reviewed_by, t.review_action, t.holders, t.predicted, "
    "t.sent_at, t.submitted_at, t.reviewed_at, t.updated_at, "
    # Whose save brought the proposals of an item a project's automatic acceptance took (ADR 0031): theirs to not check.
    "CASE WHEN coalesce(jsonb_typeof(t.document #> '{{auto_acceptance,closed_at}}'), 'null') = 'null' "
    "THEN t.document #>> '{{auto_acceptance,asked_by}}' END AS auto_asked_by, "
    # Whether a judge flagged the item's submission of now; NULL where none has read it. A statement that does not name
    # the column never runs the subquery.
    "(SELECT j.flagged FROM judgements j WHERE j.task_id = t.task_id AND j.submitted_at = t.submitted_at) AS flagged, "
    # The doubt of the project's sampling model of now on the item (NULL: it proposed nothing the item takes, or has not
    # scored it), and whether it scored it; read only by a statement that names them, as `flagged` is.
    f"(SELECT s.doubt FROM samplings s WHERE s.task_id = t.task_id AND s.model = {_SAMPLED_BY}) AS doubt, "
    f"EXISTS (SELECT 1 FROM samplings s WHERE s.task_id = t.task_id AND s.model = {_SAMPLED_BY}) AS scored, "
    # How unlike the labelled items the item was when it was last measured; NULL until it is.
    "(SELECT n.novelty FROM novelties n WHERE n.task_id = t.task_id) AS novelty "
    "FROM tasks t WHERE t.project_id = {project}"
)

#: Where an item sits in the judge's order: flagged, unread, clear.
_JUDGE_RANK: Final = sql.SQL("CASE WHEN flagged THEN 0 WHEN flagged IS NULL THEN 1 ELSE 2 END")
#: Where an item sits in the least-sure order: scored with a doubt, scored with none (the model proposed nothing), unscored.
_DOUBT_RANK: Final = sql.SQL("CASE WHEN doubt IS NOT NULL THEN 0 WHEN scored THEN 1 ELSE 2 END")
#: Where an item sits in the least-alike order: measured, not measured.
_NOVELTY_RANK: Final = sql.SQL("CASE WHEN novelty IS NOT NULL THEN 0 ELSE 1 END")
#: An item's place in the mixed order among the items a filter matches: the doubt order takes the odd places and the
#: novelty order the even ones, and an item in both stands at the earlier. NULL for an item with neither number.
_MIX_PLACE: Final = sql.SQL(
    "LEAST("
    "CASE WHEN doubt IS NOT NULL THEN 2 * row_number() OVER (PARTITION BY doubt IS NOT NULL ORDER BY doubt DESC, {0}) - 1 END, "
    "CASE WHEN novelty IS NOT NULL THEN 2 * row_number() OVER (PARTITION BY novelty IS NOT NULL ORDER BY novelty DESC, {0}) END)"
).format(_SENT_ORDER)


class Near(BaseModel):
    """The units of one dataset a listing is narrowed to, in the order it lists them: a find-similar's neighbours,
    nearest first (`annotator.similar`), rows of ``table``. An item sent naming no dataset is one of the deployment's
    ``default``, and one that records no table is of the dataset's ``default_table``."""

    dataset: str
    default: str | None = None
    table: str | None = None
    default_table: str | None = None
    units: list[str] = Field(max_length=MAX_NEAR)


class TaskFilter(BaseModel):
    """Which of a project's items a listing answers. Every field narrows; none set is the whole project."""

    states: list[TaskState] = Field(default_factory=list, max_length=len(TaskState))
    #: Only these items, by id: what an open page reads of the items a live change named (ADR 0054), a read of their rows
    #: alone whatever the project holds. None: every item.
    tasks: list[str] | None = Field(default=None, max_length=MAX_NAMED_TASKS)
    assignee: str | None = Field(default=None, min_length=1, max_length=MAX_FILTER)
    reviewer: str | None = Field(default=None, min_length=1, max_length=MAX_FILTER)
    submitter: str | None = Field(default=None, min_length=1, max_length=MAX_FILTER)
    #: Items someone other than this person submitted: a reviewer's pass leaves out their own work, which they may not
    #: review (`machines.identity_violation`).
    not_submitter: str | None = Field(default=None, min_length=1, max_length=MAX_FILTER)
    #: Items this person ever held (claimed or was assigned) or submitted: their own work.
    holder: str | None = Field(default=None, min_length=1, max_length=MAX_FILTER)
    #: Items open to this person's labeling now: their live claims, and the items nobody holds (unassigned, or sent back
    #: and so claimable again). It narrows the listing only: what they may fire on each item is its `legal_events`.
    open_to: str | None = Field(default=None, min_length=1, max_length=MAX_FILTER)
    #: A class on the item, or one under it: on a shape of its work, or proposed for it at send.
    label: str | None = Field(default=None, min_length=1, max_length=MAX_FILTER)
    #: `label` and every class under it, as the project's classes stand when the listing is read: the store's to fill.
    labels: list[str] = Field(default_factory=list)
    dataset: str | None = Field(default=None, min_length=1, max_length=MAX_FILTER)
    #: One consensus group's replicas.
    group: str | None = Field(default=None, min_length=1, max_length=MAX_FILTER)
    #: Only the items that are replicas of a consensus group.
    replicas: bool = False
    #: With true, only the items whose work holds something: at least one shape or link in their draft (a browse looks
    #: through labeled work, and an item claimed and never drawn on has none); with false, only the items whose work holds
    #: nothing (no draft, or one emptied again); unset, both.
    has_work: bool | None = None
    #: With false, only the items the project's sampling model of now has not scored (what a visit reads a score
    #: column for and asks the model about); with true, only those it has; unset, both.
    scored: bool | None = None
    #: With false, only the items not measured against the labelled ones (what a visit measures); with true, only those
    #: that are; unset, both.
    measured: bool | None = None
    date_field: DateField = DateField.UPDATED
    since: AwareDatetime | None = None
    until: AwareDatetime | None = None
    #: Only the items of these units, listed in their order whatever the sort.
    near: Near | None = None

    def clauses(self, *, with_states: bool = True) -> sql.Composed:
        """The filter as SQL over `_ITEMS`' columns, its values bound; ``with_states=False`` leaves the state out (the
        per-state counts are read under every other filter)."""
        parts: list[sql.Composable] = [sql.SQL("TRUE")]
        if with_states and self.states:
            parts.append(sql.SQL("state = ANY({})").format(sql.Literal([str(s) for s in self.states])))
        if self.tasks is not None:
            parts.append(sql.SQL("task_id = ANY({}::text[])").format(sql.Literal(self.tasks)))
        for column, value in (("assignee", self.assignee), ("reviewed_by", self.reviewer), ("submitted_by", self.submitter), ("dataset", self.dataset)):
            if value is not None:
                parts.append(sql.SQL("{} = {}").format(sql.Identifier(column), sql.Literal(value)))
        if self.group is not None:
            parts.append(sql.SQL("replica_of = {}").format(sql.Literal(self.group)))
        if self.replicas:
            parts.append(sql.SQL("replica_of IS NOT NULL"))
        if self.not_submitter is not None:
            parts.append(sql.SQL("submitted_by IS DISTINCT FROM {0} AND auto_asked_by IS DISTINCT FROM {0}").format(sql.Literal(self.not_submitter)))
        if self.holder is not None:
            parts.append(sql.SQL("(holders @> jsonb_build_array({0}::text) OR submitted_by = {0})").format(sql.Literal(self.holder)))
        if self.open_to is not None:
            parts.append(sql.SQL("(state IN ('unassigned', 'changes_requested') OR (state = 'claimed' AND assignee = {}))").format(sql.Literal(self.open_to)))
        if self.labels:
            parts.append(
                sql.SQL("(predicted ?| {0}::text[] OR EXISTS (SELECT 1 FROM drafts d WHERE d.task_id = items.task_id AND d.labels ?| {0}::text[]))").format(
                    sql.Literal(self.labels)
                )
            )
        if self.has_work is not None:
            worked = sql.SQL("EXISTS (SELECT 1 FROM drafts d WHERE d.task_id = items.task_id AND d.has_work)")
            parts.append(worked if self.has_work else sql.SQL("NOT {}").format(worked))
        if self.scored is not None:
            parts.append(sql.SQL("scored" if self.scored else "NOT scored"))
        if self.measured is not None:
            parts.append(sql.SQL("novelty IS NOT NULL" if self.measured else "novelty IS NULL"))
        column = _DATE_COLUMN[self.date_field]
        if self.since is not None:
            parts.append(sql.SQL("{} >= {}").format(column, sql.Literal(self.since)))
        if self.until is not None:
            parts.append(sql.SQL("{} < {}").format(column, sql.Literal(self.until)))
        if self.near is not None:
            parts.append(
                sql.SQL("unit = ANY({}::text[]) AND coalesce(dataset, {}::text) = {} AND coalesce(item_table, {}::text) IS NOT DISTINCT FROM {}::text").format(
                    sql.Literal(self.near.units),
                    sql.Literal(self.near.default),
                    sql.Literal(self.near.dataset),
                    sql.Literal(self.near.default_table),
                    sql.Literal(self.near.table),
                )
            )
        return sql.SQL(" AND ").join(parts)


class TaskPage(BaseModel):
    """One page of a filtered project: its task ids in order, and the numbers of the same snapshot."""

    task_ids: list[str]
    #: How many items the whole filter matches.
    matched: int
    #: How many items each state holds under every filter but the state one: what choosing a state would leave.
    state_counts: dict[TaskState, int]
    #: Where this page starts in the filtered order.
    offset: int
    #: Where ``around``'s item sits in the filtered order, or None when the filter leaves it out (or none was named).
    position: int | None = None
    #: The datasets the project's items come from, what the filter by dataset offers (at most `MAX_DATASETS`).
    datasets: list[str] = Field(default_factory=list)
    #: Each listed item's work, by task id, when the read asked for it (`AnnotatorStore.task_page`'s ``work``); an item
    #: with no draft yet is absent.
    work: dict[str, ItemWork] = Field(default_factory=dict)
    #: Each listed item's verdict on its submission of now, by task id, when the read asked for it; an item no judge has
    #: read is absent. And how many of the items the filter matches are flagged, clear and unread.
    judgements: dict[str, Judgement] = Field(default_factory=dict)
    judged: JudgeCounts | None = None
    #: What sampling knows of each listed item, by task id, when the read asked for it; an item with neither a score by
    #: the project's sampling model of now nor a novelty is absent. And how many of the items the filter matches have each.
    samplings: dict[str, ItemSampling] = Field(default_factory=dict)
    sampled: SamplingCounts | None = None
    #: What waits for the reader the read named (`PageExtras.waiting_for`).
    waiting: Waiting | None = None
    #: Which number placed each listed item in a listing ordered by the strategy, by task id.
    placed: dict[str, SampleReason] = Field(default_factory=dict)


class PageExtras(BaseModel):
    """What a page carries beside its items: each listed item's work, each one's verdict and each one's sampling score
    with the filter's counts of them, each person's part in the project, and what waits for one of them."""

    #: Whether the page itself is asked for; without it only what is counted of the whole project is read.
    items: bool = True
    work: bool = False
    judge: bool = False
    sampling: bool = False
    contributors: bool = False
    #: Who the items waiting are counted for (`Waiting`), or None for no count of them.
    waiting_for: str | None = None


class JudgeCounts(BaseModel):
    """How a judge has read the items a filter matches: how many it flagged, how many it found nothing in, and how many
    no judge has read."""

    flagged: int = 0
    clear: int = 0
    unread: int = 0


async def judgements_of(conn: Connection, *, project_id: str, filters: TaskFilter, task_ids: list[str]) -> tuple[dict[str, Judgement], JudgeCounts]:
    """The verdict on the submission of now of each of ``task_ids`` that has one, and the counts over everything
    ``filters`` matches."""
    rows = await (
        await conn.execute(
            "SELECT j.document FROM judgements j JOIN tasks t ON t.task_id = j.task_id AND t.submitted_at = j.submitted_at WHERE j.task_id = ANY(%s)",
            (task_ids,),
        )
    ).fetchall()
    verdicts = [Judgement.model_validate(row[0]) for row in rows]
    items = _ITEMS.format(project=sql.Literal(project_id))
    counted = await (
        await conn.execute(
            sql.SQL("WITH items AS ({}) SELECT {} AS rank, count(*) FROM items WHERE {} GROUP BY 1").format(items, _JUDGE_RANK, filters.clauses())
        )
    ).fetchall()
    by_rank = {int(rank): int(count) for rank, count in counted}
    return {v.task_id: v for v in verdicts}, JudgeCounts(flagged=by_rank.get(0, 0), unread=by_rank.get(1, 0), clear=by_rank.get(2, 0))


class SamplingCounts(BaseModel):
    """Of the items a filter matches, how many the project's sampling model of now has scored and not, and how many are
    measured against the labelled items and not."""

    scored: int = 0
    unscored: int = 0
    measured: int = 0
    unmeasured: int = 0


async def samplings_of(
    conn: Connection, *, project_id: str, filters: TaskFilter, task_ids: list[str], placed: dict[str, SampleReason]
) -> tuple[dict[str, ItemSampling], SamplingCounts]:
    """What sampling knows of each of ``task_ids`` (its score by the project's sampling model of now, its novelty, and
    which of them ``placed`` it), and the counts over everything ``filters`` matches."""
    by = sql.SQL(_SAMPLED_BY).format(project=sql.Literal(project_id))
    scored = await (
        await conn.execute(sql.SQL("SELECT s.document FROM samplings s WHERE s.task_id = ANY({}) AND s.model = {}").format(sql.Literal(task_ids), by))
    ).fetchall()
    measured = await (await conn.execute("SELECT document FROM novelties WHERE task_id = ANY(%s)", (task_ids,))).fetchall()
    known = {task_id: ItemSampling(placed_by=reason) for task_id, reason in placed.items()}
    for (document,) in scored:
        score = Sampling.model_validate(document)
        known.setdefault(score.task_id, ItemSampling()).score = score
    for (document,) in measured:
        novelty = Novelty.model_validate(document)
        known.setdefault(novelty.task_id, ItemSampling()).novelty = novelty
    items = _ITEMS.format(project=sql.Literal(project_id))
    counted = await (
        await conn.execute(
            sql.SQL(
                "WITH items AS ({}) SELECT count(*) FILTER (WHERE scored), count(*) FILTER (WHERE novelty IS NOT NULL), count(*) FROM items WHERE {}"
            ).format(items, filters.clauses())
        )
    ).fetchone()
    with_score, with_novelty, total = (int(n) for n in counted) if counted else (0, 0, 0)
    return known, SamplingCounts(scored=with_score, unscored=total - with_score, measured=with_novelty, unmeasured=total - with_novelty)


#: The most whole-item tags one item's work answers in a listing (`ItemWork.tags`): a bulk label reads an item's tags to
#: replace them, and an item past this many is one to open on the canvas.
MAX_WORK_TAGS: Final = 64


class ProposedBy(BaseModel):
    """The model that proposed a tag, as its row names it: the name its `model:<name>` source carries, its version and
    its score."""

    model: str
    version: str | None
    score: float | None


class WorkTag(BaseModel):
    """One whole-item tag of an item's work: its shape id, its class, whether it carries more than its class (text,
    attributes, or a link to or from it: what a new label would discard), whether it is a proposal no person has kept
    (`prediction`), and for a model's proposal the model that made it."""

    id: str
    label: str | None
    detailed: bool
    prediction: bool
    #: Accepted by its model with no person (ADR 0031); `proposed_by` then names the model, its version and score.
    auto_accepted: bool = False
    proposed_by: ProposedBy | None = None


class ItemWork(BaseModel):
    """What a bulk label reads of one item's work: the draft's revision (0 before its first save), which a change states as
    the revision it was built on, its whole-item tags, at most `MAX_WORK_TAGS` (`tags_cut` when it holds more), and how
    many proposals of any shape it holds that no person kept or removed (an item holding one cannot be submitted)."""

    revision: int
    tags: list[WorkTag]
    tags_cut: bool
    proposals: int
    #: The beginning of the item's own text where its work holds it (at most 500 characters, `annotator_own_text`): what
    #: its text reads now, which a cell shows in place of its dataset row's. None while its work holds none.
    text: str | None = None


#: Each listed item's draft revision, its first tags and its count of proposals, read from the drafts' generated
#: `work_tags` and `proposals` columns (`schema.sql`, `annotator_work_tags`) so a listing never reads a draft's whole document; an item with no draft has no row here.
_WORK: Final = (
    "SELECT d.task_id, d.revision, jsonb_path_query_array(d.work_tags, '$[0 to $last]', jsonb_build_object('last', %(cap)s - 1)), "
    "jsonb_array_length(d.work_tags), d.proposals, d.own_text "
    "FROM drafts d WHERE d.task_id = ANY(%(ids)s)"
)


async def work_of(conn: Connection, task_ids: list[str]) -> dict[str, ItemWork]:
    """The work of each of ``task_ids`` that has a draft, keyed by task id."""
    rows = await (await conn.execute(_WORK, {"ids": task_ids, "cap": MAX_WORK_TAGS})).fetchall()
    return {
        str(task_id): ItemWork(
            revision=int(revision),
            tags=[WorkTag.model_validate(t) for t in tags],
            tags_cut=int(count) > MAX_WORK_TAGS,
            proposals=int(proposals),
            text=own_text,
        )
        for task_id, revision, tags, count, proposals, own_text in rows
    }


class Contributor(BaseModel):
    """One person's part in a project, over all its items (the manager's per-person summary)."""

    principal: str
    #: Items they submitted (to review, or straight to accepted where the project takes no review).
    submitted: int = 0
    #: Of those, how many are accepted.
    accepted: int = 0
    #: Of those, how many a review sent back: the review of that submission, not one made before it (a send-back of an
    #: earlier submission, by them or by another) nor a manager's reopening of accepted work.
    changes_requested: int = 0
    #: Items they hold now and have not submitted.
    open: int = 0
    #: Items they reviewed.
    reviewed: int = 0


#: States an item still sits with its holder in.
_OPEN_STATES: Final = frozenset({TaskState.UNASSIGNED, TaskState.CLAIMED, TaskState.CHANGES_REQUESTED})


#: Each sampling strategy's order over `listed` (`page_of`): the rank that groups the items, and their order within a
#: group. A strategy absent here lists items in item order.
_SAMPLING_ORDER: Final = {
    SamplingStrategy.LEAST_SURE: (_DOUBT_RANK, sql.SQL("doubt DESC NULLS LAST")),
    SamplingStrategy.LEAST_ALIKE: (_NOVELTY_RANK, sql.SQL("novelty DESC NULLS LAST")),
    SamplingStrategy.MIX: (sql.SQL("CASE WHEN mix_place IS NOT NULL THEN 0 ELSE 1 END"), sql.SQL("mix_place ASC NULLS LAST")),
}
#: Which number placed an item, under each strategy.
_PLACED_BY: Final = {
    SamplingStrategy.LEAST_SURE: sql.SQL("CASE WHEN doubt IS NOT NULL THEN 'least_sure' END"),
    SamplingStrategy.LEAST_ALIKE: sql.SQL("CASE WHEN novelty IS NOT NULL THEN 'least_alike' END"),
    SamplingStrategy.MIX: sql.SQL("CASE WHEN mix_place % 2 = 1 THEN 'least_sure' WHEN mix_place % 2 = 0 THEN 'least_alike' END"),
}


async def _strategy_of(conn: Connection, project_id: str) -> SamplingStrategy:
    """The project's sampling strategy, read in the listing's own snapshot."""
    row = await (await conn.execute("SELECT document ->> 'sampling' FROM projects WHERE project_id = %s", (project_id,))).fetchone()
    return SamplingStrategy(row[0]) if row is not None and row[0] is not None else SamplingStrategy.OFF


def _order(sort: TaskSort, order: SortOrder, strategy: SamplingStrategy, near: Near | None) -> sql.Composed:
    if near is not None:
        # The neighbours' own order, nearest first, whatever was asked; an item's replicas in item order.
        return sql.SQL("array_position({}::text[], unit), {}").format(sql.Literal(near.units), _SENT_ORDER)
    direction = sql.SQL("DESC") if order is SortOrder.DESC else sql.SQL("ASC")
    if sort is TaskSort.SAMPLING and strategy in _SAMPLING_ORDER:
        rank, within = _SAMPLING_ORDER[strategy]
        return sql.SQL("{} {}, {}, {}").format(rank, direction, within, _SENT_ORDER)
    if sort in (TaskSort.ITEM, TaskSort.SAMPLING):
        return sql.Composed([_SENT_ORDER_TURNED if order is SortOrder.DESC else _SENT_ORDER])
    if sort is TaskSort.JUDGE:
        return sql.SQL("{} {}, submitted_at ASC NULLS LAST, {}").format(_JUDGE_RANK, direction, _SENT_ORDER)
    # NULLS LAST either way: an item with no such instant (or no assignee) is never what a person sorted to find.
    return sql.SQL("{} {} NULLS LAST, {}").format(_SORT_KEY[sort], direction, _SENT_ORDER)


async def page_of(
    conn: Connection,
    project_id: str,
    filters: TaskFilter,
    *,
    sort: TaskSort,
    order: SortOrder,
    limit: int,
    offset: int,
    around: str | None = None,
) -> TaskPage:
    """One page of the project's items under ``filters``, in ``sort`` order, and the counts of the same snapshot.

    With ``around``, the page is the one that holds that item near its middle (the item's neighbours, for walking
    a filtered set one item at a time), and ``offset`` is ignored; an item the filter leaves out pages from ``offset``.
    The caller runs this inside one transaction (`AnnotatorStore.task_page` makes it a repeatable-read one).
    """
    items = _ITEMS.format(project=sql.Literal(project_id))
    where = filters.clauses()
    strategy = await _strategy_of(conn, project_id) if sort is TaskSort.SAMPLING else SamplingStrategy.OFF
    ordering = _order(sort, order, strategy, filters.near)
    # The items the filter matches, each with its place in the mixed order where the listing is ordered by it: a place
    # counts over the matched items, so it is worked out after the filter and before the page is cut.
    listed = sql.SQL("SELECT items.*, {} AS mix_place FROM items WHERE {}").format(
        _MIX_PLACE if strategy is SamplingStrategy.MIX else sql.SQL("NULL::bigint"), where
    )
    placed_by = _PLACED_BY.get(strategy, sql.SQL("NULL"))
    matched_row = await (await conn.execute(sql.SQL("WITH items AS ({}) SELECT count(*) FROM items WHERE {}").format(items, where))).fetchone()
    matched = int(matched_row[0]) if matched_row else 0
    counts_rows = await (
        await conn.execute(
            sql.SQL("WITH items AS ({}) SELECT state, count(*) FROM items WHERE {} GROUP BY state").format(items, filters.clauses(with_states=False))
        )
    ).fetchall()
    state_counts = dict.fromkeys(TaskState, 0)
    for state, count in counts_rows:
        state_counts[TaskState(state)] = int(count)
    position: int | None = None
    if around is not None:
        found = await (
            await conn.execute(
                sql.SQL(
                    "WITH items AS ({}), listed AS ({}) "
                    "SELECT pos FROM (SELECT task_id, row_number() OVER (ORDER BY {}) - 1 AS pos FROM listed) x WHERE task_id = {}"
                ).format(items, listed, ordering, sql.Literal(around))
            )
        ).fetchone()
        if found is not None:
            position = int(found[0])
            offset = max(0, position - limit // 2)
    rows = await (
        await conn.execute(
            sql.SQL("WITH items AS ({}), listed AS ({}) SELECT task_id, {} FROM listed ORDER BY {} LIMIT {} OFFSET {}").format(
                items, listed, placed_by, ordering, sql.Literal(limit), sql.Literal(offset)
            )
        )
    ).fetchall()
    datasets = await (await conn.execute(_DATASETS, {"project": project_id, "limit": MAX_DATASETS})).fetchall()
    return TaskPage(
        task_ids=[str(r[0]) for r in rows],
        matched=matched,
        state_counts=state_counts,
        offset=offset,
        position=position,
        datasets=[str(r[0]) for r in datasets],
        placed={str(r[0]): SampleReason(r[1]) for r in rows if r[1] is not None},
    )


async def contributors_of(conn: Connection, project_id: str) -> list[Contributor]:
    """Each person's part in the project over all its items, busiest first, ties by principal."""
    items = _ITEMS.format(project=sql.Literal(project_id))
    rows = await (
        await conn.execute(
            sql.SQL(
                "WITH items AS ({}) SELECT state, assignee, submitted_by, submitted_at, reviewed_by, reviewed_at, review_action FROM items "
                # Most items of a large project are nobody's yet.
                "WHERE num_nonnulls(assignee, submitted_by, reviewed_by) > 0"
            ).format(items)
        )
    ).fetchall()
    people: dict[str, Contributor] = {}

    def of(principal: str) -> Contributor:
        return people.setdefault(principal, Contributor(principal=principal))

    for state_text, assignee, submitted_by, submitted_at, reviewed_by, reviewed_at, review_action in rows:
        state = TaskState(state_text)
        # Whoever submitted an item owns the submission, not whoever holds it now.
        if submitted_by:
            row = of(submitted_by)
            row.submitted += 1
            if state is TaskState.ACCEPTED:
                row.accepted += 1
            # The review on the task is kept through a resubmission and a reopening, so it judged this submission only
            # when it came after it.
            elif review_action == "request_changes" and reviewed_at is not None and submitted_at is not None and reviewed_at >= submitted_at:
                row.changes_requested += 1
        if assignee and not submitted_by and state in _OPEN_STATES:
            of(assignee).open += 1
        if reviewed_by:
            of(reviewed_by).reviewed += 1
    return sorted(people.values(), key=lambda c: (-c.submitted, -c.open, -c.reviewed, c.principal))


class Waiting(BaseModel):
    """What of a project's items waits for one reader, each number that of the list it opens."""

    #: Open to their labeling: their live claims, and the items nobody holds.
    to_label: int
    #: In review, submitted by somebody else.
    to_review: int
    #: Holding work, whoever did it, and of those the ones they held or submitted.
    labeled: int
    labeled_by_reader: int


#: The states an item that holds somebody's work can be in (`#lib/projects/item-query.ts`'s `LABELED_STATES`).
_LABELED_STATES: Final = [TaskState.CLAIMED, TaskState.IN_REVIEW, TaskState.CHANGES_REQUESTED, TaskState.ACCEPTED]


class ProjectWaiting(BaseModel):
    """A project with items that wait for one person, and how many."""

    project_id: str
    #: Its title, else its short name.
    name: str
    tenant: str
    to_label: int = 0
    to_review: int = 0


class UnfinishedPublish(BaseModel):
    """A project whose publish runs, or failed and was not taken up again."""

    project_id: str
    name: str
    tenant: str
    failed: bool


#: The project states whose items still take labels and reviews: closing the labeling ends the sending of items, and what
#: is unfinished then is what a publish waits for.
_WORKED_STATES: Final = [ProjectState.LABELING, ProjectState.FROZEN]

_NAME: Final = "coalesce(nullif(p.document ->> 'title', ''), p.document ->> 'slug')"


async def waiting_among(
    conn: Connection, reader: str, *, labels: Collection[str] | None, reviews: Collection[str] | None, publishes: Collection[str] | None
) -> tuple[list[ProjectWaiting], list[UnfinishedPublish]]:
    """What waits for ``reader`` in the projects they may label in, review in and publish, each None for every project."""
    opened = await (
        await conn.execute(
            sql.SQL("SELECT p.project_id, {name}, p.tenant FROM projects p WHERE p.state = ANY({states}) AND ({every} OR p.project_id = ANY({among}))").format(
                name=sql.SQL(_NAME),
                states=sql.Literal([str(state) for state in _WORKED_STATES]),
                every=sql.Literal(labels is None or reviews is None),
                among=sql.Literal(sorted({*(labels or ()), *(reviews or ())})),
            )
        )
    ).fetchall()
    counted = sql.SQL(", ").join(
        sql.SQL("count(*) FILTER (WHERE {})").format(listed.clauses())
        for listed in (TaskFilter(open_to=reader), TaskFilter(states=[TaskState.IN_REVIEW], not_submitter=reader))
    )
    items = _ITEMS.format(project=sql.SQL("ANY({})").format(sql.Literal([row[0] for row in opened])))
    counts = {
        project_id: (to_label, to_review)
        for project_id, to_label, to_review in await (
            await conn.execute(sql.SQL("WITH items AS ({}) SELECT project_id, {} FROM items GROUP BY project_id").format(items, counted))
        ).fetchall()
    }
    waiting: list[ProjectWaiting] = []
    for project_id, name, tenant in opened:
        to_label, to_review = counts.get(project_id, (0, 0))
        found = ProjectWaiting(
            project_id=project_id,
            name=name,
            tenant=tenant,
            to_label=to_label if labels is None or project_id in labels else 0,
            to_review=to_review if reviews is None or project_id in reviews else 0,
        )
        if found.to_label or found.to_review:
            waiting.append(found)
    unfinished = await (
        await conn.execute(
            sql.SQL(
                "SELECT p.project_id, {name}, p.tenant, p.state = 'publish_failed' FROM projects p "
                "WHERE p.state IN ('publishing', 'publish_failed') AND ({every} OR p.project_id = ANY({among})) ORDER BY 2, 1"
            ).format(name=sql.SQL(_NAME), every=sql.Literal(publishes is None), among=sql.Literal(sorted(publishes or ())))
        )
    ).fetchall()
    waiting.sort(key=lambda w: (-(w.to_label + w.to_review), w.name, w.project_id))
    return waiting, [UnfinishedPublish(project_id=i, name=n, tenant=t, failed=f) for i, n, t, f in unfinished]


async def waiting_of(conn: Connection, project_id: str, reader: str) -> Waiting:
    """What of the project waits for ``reader``, in one pass over its items."""
    lists = (
        TaskFilter(open_to=reader),
        TaskFilter(states=[TaskState.IN_REVIEW], not_submitter=reader),
        TaskFilter(states=_LABELED_STATES, has_work=True),
        TaskFilter(states=_LABELED_STATES, has_work=True, holder=reader),
    )
    counts = sql.SQL(", ").join(sql.SQL("count(*) FILTER (WHERE {})").format(listed.clauses()) for listed in lists)
    row = await (
        await conn.execute(sql.SQL("WITH items AS ({}) SELECT {} FROM items").format(_ITEMS.format(project=sql.Literal(project_id)), counts))
    ).fetchone()
    assert row is not None, "an aggregate answers one row"
    return Waiting(to_label=row[0], to_review=row[1], labeled=row[2], labeled_by_reader=row[3])


def principals_in(documents: Iterable[dict[str, Any]]) -> set[str]:
    """Every principal a task document names: who holds it, held it, submitted, reviewed, noted or moved it."""
    found: set[str] = set()
    for doc in documents:
        found.update(p for p in (doc.get("assignee"), doc.get("submitted_by"), doc.get("reviewed_by")) if isinstance(p, str))
        found.update(p for p in doc.get("holders") or [] if isinstance(p, str))
        for entry in [*(doc.get("review_notes") or []), *(doc.get("transitions") or [])]:
            if isinstance(entry, dict) and isinstance(entry.get("by"), str):
                found.add(entry["by"])
    return found


__all__ = [
    "MAX_FILTER",
    "MAX_NAMED_TASKS",
    "MAX_NEAR",
    "MAX_OFFSET",
    "MAX_WORK_TAGS",
    "Contributor",
    "DateField",
    "ItemWork",
    "JudgeCounts",
    "Near",
    "PageExtras",
    "ProjectWaiting",
    "SamplingCounts",
    "SortOrder",
    "TaskFilter",
    "TaskPage",
    "TaskSort",
    "UnfinishedPublish",
    "Waiting",
    "WorkTag",
    "contributors_of",
    "judgements_of",
    "page_of",
    "principals_in",
    "samplings_of",
    "waiting_among",
    "waiting_of",
    "work_of",
]
