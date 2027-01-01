<script lang="ts">
	// The DATA MANAGER: a project's items as one table a manager works in, and the queue an annotator and a reviewer
	// work from. The annotator filters, sorts and pages (`pageTasks`, `GET /projects/{id}/tasks`): the browser holds one
	// page, and every count beside it (how many match, how many each state holds) is the annotator's, from the same
	// snapshot. The address is the view: the filters, the sort, the page and its size are the page's URL
	// (`item-query.ts`), so a link, a reload and Back restore the screen.
	//
	// Every action button renders from the task's OWN `legal_events`: what the annotator says THIS reader may fire on it
	// now (their role, and the identity rules: no verdict on their own submission, no holder's event on another's
	// claim), the one rule the quick view and the canvas's panel read too. A denial is still the door's 403 or 409,
	// shown as it is; a disabled button is never the gate.
	//
	// SAMPLING (ADR 0034): while the project's strategy is on, the table is in its order unless the address names another
	// sort (a column's header), and each item says why it stands where it does and who chose it to be sent.
	import { classOptions, type DeclaredClass } from '#lib/labels/class-tree.ts';
	import { DATE_LOCALE, formatDay } from '#lib/dates.ts';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import {
		createSvelteTable,
		DataTable,
		getCoreRowModel,
		renderSnippet,
		selectionColumn,
		sortableHeader,
		type ColumnDef,
		type PaginationState,
		type RowSelectionState,
		type SortingState,
	} from '@ui-kit/core/data-table';
	import { Alert, AlertDescription } from '@ui-kit/core/alert';
	import * as AlertDialog from '@ui-kit/core/alert-dialog';
	import { Badge } from '@ui-kit/core/badge';
	import { Chip } from '@ui-kit/core/chip';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import { Dialog } from '@ui-kit/core/dialog';
	import { DateRangePicker } from '@ui-kit/core/date-range-picker';
	import { HoldToConfirm } from '@ui-kit/core/hold-to-confirm';
	import { Input } from '@ui-kit/core/input';
	import * as Popover from '@ui-kit/core/popover';
	import { ResizableSplit } from '@ui-kit/core/resizable-split';
	import { Select } from '@ui-kit/core/select';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import { StateStrip } from '@ui-kit/core/state-strip';
	import { CalendarDays, CircleAlert, Ellipsis, Inbox, Play, SearchX, Users } from '@lucide/svelte';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import * as Empty from '@ui-kit/core/empty';
	import * as Sheet from '@ui-kit/core/sheet';
	import { toast } from '@ui-kit/core/toast';

	import { linkWith } from '#lib/project.ts';
	import { taskCanvasHref } from '#lib/canvas/task-stream.ts';
	import { readOnlyReason } from '#lib/canvas/editability.ts';
	import {
		allMatching,
		BULK_CAP,
		corpusRows,
		dropTask,
		fetchMembers,
		fireTaskEvent,
		importAnnotations,
		pageTasks,
	} from '#lib/api/projects.api.ts';
	import type { LiveChange } from '#lib/api/live.svelte.ts';
	import { LiveList } from './live-list.ts';
	import { askJudgeAfterSubmit } from './judge.ts';
	import { datasetView } from '#lib/api/explore.api.ts';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import { bulkActions, targetsFor } from './bulk-events.ts';
	import { indexRows, rowFor, rowsAsked } from './corpus-rows.ts';
	import { corpusText, datasetShortNames, mediaText, predictedLabels } from './item-columns.ts';
	import AnnotatorMetrics from './AnnotatorMetrics.svelte';
	import ItemThumb from './ItemThumb.svelte';
	import StateWord from './StateWord.svelte';
	import TaskGrid from './TaskGrid.svelte';
	import type { QueueView } from './queue-view.ts';
	import QuickView from './QuickView.svelte';
	import JudgeQuestion from './JudgeQuestion.svelte';
	import SamplingReason from './SamplingReason.svelte';
	import SendBackDialog from './SendBackDialog.svelte';
	import { afterVerdict } from './quick-view.ts';
	import LeaseChip from './LeaseChip.svelte';
	import PersonName from '#lib/identity/PersonName.svelte';
	import { personName } from '#lib/identity/people.ts';
	import { itemNameParts } from '#lib/item-name.ts';
	import {
		ANNOTATOR_HINT,
		EVENT_LABELS,
		STATE_LABELS,
		STATE_TONES,
		eventLabel,
		landsIn,
		VERDICTS,
	} from './presentation.ts';
	import { told } from '#lib/told.ts';
	import { assignWording, eventWording } from './event-words.ts';
	import {
		DATE_FIELDS,
		DEFAULT_QUERY,
		doorParams,
		filtering,
		readItemQuery,
		TASK_STATES,
		writeItemQuery,
		type ItemQuery,
		type Sort,
	} from './item-query.ts';
	import type {
		Adjudication,
		Contributor,
		People,
		SamplingStrategy,
		TaskDetail,
		TaskState,
	} from '#lib/api/projects.types.ts';
	import { standsBehind } from './auto-accept.ts';
	import AutoMark from './AutoMark.svelte';
	import { counted } from '#lib/words.ts';

	let {
		projectId,
		permissions,
		me,
		classes = [],
		contributors = [],
		contributorPeople = {},
		consensusN = 1,
		adjudications = {},
		droppable = false,
		sampling = 'off',
		view = 'list',
		openTo = null,
		onchanged,
	}: {
		projectId: string;
		/** The project permissions the reader holds: whether they manage (assign, the members), and whether an item opens
		 *  to annotate or to view. */
		permissions: readonly string[];
		me: string | null;
		/** The project's classes, for the filter by class. */
		classes?: readonly DeclaredClass[];
		/** Each person's part in the project (the annotator's count over every item), for the filters by person. */
		contributors?: readonly Contributor[];
		/** The names of those people. */
		contributorPeople?: People;
		/** The labeling task's `consensus_n`: labels the replica chip ("replica k/N"). */
		consensusN?: number;
		/** Group id → the manager's canonical pick: marks the winning replica. */
		adjudications?: Record<string, Adjudication>;
		/** Whether this project can still have items removed (draft/labeling). The door re-checks. */
		droppable?: boolean;
		/** The project's sampling strategy: whether the table offers its order and each item's reason. */
		sampling?: SamplingStrategy;
		/** A list, or the items' pictures. */
		view?: QueueView;
		/** Whose labeling the items are open to: only their claims, and those nobody holds; null for every item. */
		openTo?: string | null;
		/** Fired after any action that changed items, so the page reads the project again, and this tab (`reload`). */
		onchanged: () => void;
	} = $props();

	// The address a change asked for while its navigation is under way: the view is read from it until the URL holds it,
	// so a second change made before the first lands (a date field picked, then a day typed) builds on the first rather
	// than on the address the first is replacing.
	let asked = $state.raw<URLSearchParams | null>(null);
	// The strategy orders the queue: while it is on, an address that names no sort is in sampling order, and any other
	// sort is written into the address.
	const defaultSort = $derived<Sort>(sampling === 'off' ? 'item' : 'sampling');
	const query = $derived(readItemQuery(asked ?? page.url.searchParams, defaultSort));
	const filter = $derived.by(() => {
		const params = doorParams(query, me);
		if (openTo !== null) params.set('open_to', openTo);
		return params.toString();
	});
	// Of its own, so the project read again with its strategy as it was does not ask for the page again.
	const samples = $derived(sampling !== 'off');
	const pageAsked = $derived({
		projectId,
		filter,
		limit: query.size,
		offset: (query.page - 1) * query.size,
		judge: true,
		sampling: samples,
	});
	const read = $derived(pageTasks(pageAsked));
	const live = new LiveList(() => ({ read, asked: pageAsked, counts: true }));
	const answer = $derived(read.current);
	const listing = $derived(answer?.ok ? answer.data : null);
	const people = $derived<People>(listing?.people ?? {});

	// SELECTION. Keyed by task id; `known` holds the selected items' documents, so a selection carried past this page
	// ("every item matching the filter") still knows each item's own legal events.
	let rowSelection = $state<RowSelectionState>({});
	let known = $state.raw(new Map<string, TaskDetail>());

	/** Go to the address that holds ``next``: a filter change goes back to the first page and clears the selection. */
	function show(next: ItemQuery, { keepPage = false }: { keepPage?: boolean } = {}): void {
		if (!keepPage) {
			next = { ...next, page: 1 };
			rowSelection = {};
			known = new Map();
		}
		const address = writeItemQuery(next, asked ?? page.url.searchParams, defaultSort);
		asked = address;
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the same path, its query changed
		void goto(`?${address}`, { reset: false }).finally(() => {
			if (asked === address) asked = null;
		});
	}
	/** After an action changed items: the page reads the project again, this tab's reads with it (`reload`). */
	function refresh(): void {
		onchanged();
	}

	/** Read again everything this tab shows: the page of items with its counts, and the members a manager assigns from.
	 *  The project page calls it on its Refresh and when the reader comes back to the window. */
	export function reload(members = true): void {
		void read.refresh();
		if (members) void membersRead?.refresh();
	}

	/** Show what other people did to the items of this page (`live-list.ts`). A save of an item's work changes only which
	 *  items a class finds. */
	export function tell(changes: LiveChange[]): void {
		live.tell(query.label === null ? changes.filter(({ kind }) => kind !== 'draft') : changes);
	}
	/** Read the page whole where the changes told left its counts out of date. */
	export const catchUp = (): void => live.catchUp();

	/** The item's labeling page, carrying the reader's project. */
	const link = $derived(linkWith(projectId));
	function canvasHref(task: TaskDetail): string {
		return link(taskCanvasHref(task, projectId));
	}
	/** What opening the item is, to this reader now: the work they may do on it, or a look at it. */
	function canvasVerb(task: TaskDetail): 'Annotate' | 'Review' | 'View' {
		if (readOnlyReason(task, permissions, me) !== null) return 'View';
		return task.state === 'in_review' ? 'Review' : 'Annotate';
	}
	/** An item nobody holds that this reader may take: annotating it is claiming it, then opening it. */
	const claimable = (task: TaskDetail): boolean =>
		task.legal_events.some((e) => e.event === 'claim');
	function look(task: TaskDetail): void {
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- `link` resolves the path
		void goto(canvasHref(task));
	}
	async function annotate(task: TaskDetail): Promise<void> {
		if (busy) return;
		busy = `${task.task_id}:claim`;
		refusal = null;
		const result = await fireTaskEvent({ taskId: task.task_id, event: 'claim' });
		busy = null;
		if (result.ok) {
			// oxlint-disable-next-line svelte/no-navigation-without-resolve -- `link` resolves the path
			await goto(canvasHref(task));
			return;
		}
		// Someone else took it first, most likely: the table is read again behind the reason.
		refusal = result.detail;
		refresh();
	}

	const tasks = $derived(listing?.details ?? []);

	// The dataset row behind each item on this page, and its dataset's declaration, to call it by its document's title.
	// Decoration on a table that works without them: an unreachable viewer costs the names, never the table.
	const rowReads = $derived(rowsAsked(tasks).map((asked) => ({ asked, read: corpusRows(asked) })));
	const rowIndex = $derived(
		new Map(
			rowReads.flatMap(({ asked, read }) => [
				...indexRows(asked, read.current?.rows ?? [], read.current?.keyFields ?? []),
			]),
		),
	);
	const viewReads = $derived(
		new Map(
			[...new Set(tasks.map((t) => t.source.where).filter((w): w is string => !!w))].map((w) => [
				w,
				datasetView(w),
			]),
		),
	);
	/** The item's name in its two parts (`itemNameParts`), once its row and its dataset's view are read. */
	function namePartsOf(task: TaskDetail): { title: string; sep: string; place: string } | null {
		const row = rowFor(task, rowIndex);
		const view = task.source.where ? viewReads.get(task.source.where)?.current : undefined;
		return row && view ? itemNameParts(view, row) : null;
	}
	function nameOf(task: TaskDetail): string | null {
		const parts = namePartsOf(task);
		return parts ? `${parts.title}${parts.sep}${parts.place}` : null;
	}
	const called = (task: TaskDetail): string => nameOf(task) ?? task.source.keys[0] ?? task.task_id;

	/** The item "Start labeling" opens: one the reader holds already, else the first nobody does. */
	const first = $derived(tasks.find((t) => !claimable(t)) ?? tasks[0]);

	// QUICK VIEW: one item beside the table, walked with prev/next over this page.
	let quickId = $state<string | null>(null);
	let quickOpen = $state(false);
	function openQuick(task: TaskDetail): void {
		quickId = task.task_id;
		quickOpen = true;
	}

	let busy = $state<string | null>(null);
	/** Why an act was refused, or what it left undone: it stays above the table until it is dismissed or another act is
	 *  taken, since it names what to do about it. What an act DID is a toast, said once. */
	let refusal = $state<string | null>(null);
	let changesFor = $state<TaskDetail | null>(null);
	/** Whether the reviewer found the judge's flag on the item they send back right; yes until they say no. */
	let flagRight = $state(true);
	const changesFlagged = $derived((changesFor?.judgement?.flags.length ?? 0) > 0);
	let changesOpen = $state(false);

	async function fire(
		task: TaskDetail,
		event: string,
		opts?: { message?: string; assignee?: string; judge_agreed?: boolean },
	): Promise<void> {
		if (busy) return;
		busy = `${task.task_id}:${event}`;
		refusal = null;
		const result = await fireTaskEvent({ taskId: task.task_id, event, ...opts });
		busy = null;
		if (!result.ok) {
			refusal = result.detail;
			return;
		}
		if (event === 'submit') askJudgeAfterSubmit(result.data);
		toast.success(told(eventWording(event, landsIn([task])).done, called(task)));
		refresh();
	}

	async function fireFromQuick(task: TaskDetail, event: string): Promise<void> {
		const next = afterVerdict(tasks, task.task_id);
		await fire(task, event);
		if (refusal !== null) return;
		quickId = next;
		quickOpen = next !== null;
	}

	const selectedIds = $derived(Object.keys(rowSelection).filter((id) => rowSelection[id]));
	const selected = $derived(
		selectedIds
			.map((id) => tasks.find((t) => t.task_id === id) ?? known.get(id))
			.filter((t): t is TaskDetail => t !== undefined),
	);
	const available = $derived(bulkActions(selected, selectedIds));
	const assignable = $derived(
		selected.filter((t) => t.legal_events.some((e) => e.event === 'assign')),
	);
	let bulkBusy = $state(false);
	let selectingAll = $state(false);
	const matched = $derived(listing?.matched ?? 0);
	const pageAllSelected = $derived(tasks.length > 0 && tasks.every((t) => rowSelection[t.task_id]));

	/** Select every item the filter matches (at most `BULK_CAP`), read from the annotator a page at a time. */
	async function selectAllMatching(): Promise<void> {
		selectingAll = true;
		const result = await allMatching(projectId, filter);
		selectingAll = false;
		if (!result.ok) {
			refusal = result.detail;
			return;
		}
		const all = result.data.tasks;
		known = new Map(all.map((t) => [t.task_id, t]));
		rowSelection = Object.fromEntries(all.map((t) => [t.task_id, true]));
		if (result.data.capped)
			refusal = `The filter matches ${matched.toLocaleString()} items: the first ${BULK_CAP.toLocaleString()} are selected. Narrow the filter to act on the rest.`;
	}
	function clearSelection(): void {
		rowSelection = {};
		known = new Map();
	}

	/** Run ``act`` on each of ``targets``, ONE gated call per item, reported per item: there is no transaction across
	 *  items, so a refusal on one leaves the rest alone and is named. Done for one item's own row (``row``), the notice
	 *  names that item; for a selection, it counts them. */
	async function eachOf(
		targets: TaskDetail[],
		act: (t: TaskDetail) => Promise<{ ok: true } | { ok: false; detail: string }>,
		done: string,
		{ row = false }: { row?: boolean } = {},
	): Promise<void> {
		if (bulkBusy || targets.length === 0) return;
		bulkBusy = true;
		refusal = null;
		const failures: string[] = [];
		for (const task of targets) {
			const result = await act(task);
			if (!result.ok) failures.push(`${called(task)}: ${result.detail}`);
		}
		bulkBusy = false;
		clearSelection();
		if (failures.length === 0)
			toast.success(told(done, row && targets[0] ? called(targets[0]) : targets.length));
		else refusal = `${targets.length - failures.length} of ${targets.length} — ${failures[0]}`;
		refresh();
	}

	async function bulkFire(event: string): Promise<void> {
		const targets = targetsFor(selected, selectedIds, event);
		await eachOf(
			targets,
			async (t) => {
				const result = await fireTaskEvent({ taskId: t.task_id, event });
				if (result.ok && event === 'submit') askJudgeAfterSubmit(result.data);
				return result;
			},
			eventWording(event, landsIn(targets)).done,
		);
	}

	// REMOVE is held to confirm (or pressed twice), so no single click discards an item's queued work. A refused remove
	// gives the control back to its resting face.
	let bulkRemoved = $state(false);
	async function bulkRemove(): Promise<void> {
		await eachOf([...selected], (t) => dropTask({ projectId, taskId: t.task_id }), 'Removed');
		bulkRemoved = false;
	}

	/** An act asked for that takes something away, waiting for the person's yes: an item's removal from its row, or a
	 *  selection's skip. */
	let asked$ = $state<{ title: string; description: string; act: string; yes: () => void } | null>(
		null,
	);
	let askOpen = $state(false);
	function confirmFirst(asking: NonNullable<typeof asked$>): void {
		asked$ = asking;
		askOpen = true;
	}

	async function remove(task: TaskDetail): Promise<void> {
		if (busy !== null) return;
		busy = `${task.task_id}:drop`;
		refusal = null;
		const result = await dropTask({ projectId, taskId: task.task_id });
		busy = null;
		if (!result.ok) {
			refusal = result.detail;
			return;
		}
		if (result.data.removed) toast.success(told('Removed', called(task)));
		else toast.info('That item was already gone.');
		refresh();
	}

	// IMPORT: annotations made elsewhere, read into the draft of one item its holder has claimed. The file goes to the
	// task's import door as raw Arrow IPC bytes; every refusal names its offender (a label outside the taxonomy, a
	// relation not declared, an id already in the draft) and is shown in the door's own words, which is what lets someone
	// fix the file. One file field serves the table: the menu item says which item it is for.
	let importInput = $state<HTMLInputElement | null>(null);
	let importFor: TaskDetail | null = null;
	function chooseImport(task: TaskDetail): void {
		importFor = task;
		importInput?.click();
	}
	async function importChosen(e: Event & { currentTarget: HTMLInputElement }): Promise<void> {
		const file = e.currentTarget.files?.[0];
		// Emptied, so choosing the same file again after a refusal is a change too.
		e.currentTarget.value = '';
		const task = importFor;
		if (!file || !task || busy !== null) return;
		busy = `${task.task_id}:import`;
		refusal = null;
		const result = await importAnnotations({
			taskId: task.task_id,
			bytes: await file.arrayBuffer(),
		});
		busy = null;
		if (!result.ok) {
			refusal = `${called(task)}: ${result.detail}`;
			return;
		}
		const n = result.data.imported;
		toast.success(told(`Imported ${counted(n, 'annotation')}`, called(task)));
		refresh();
	}

	// ASSIGN: a manager names who takes the items, chosen from the project's members by name (or typed as a principal).
	let assignFor = $state<TaskDetail[] | null>(null);
	/** Whether the assignment was asked from one item's row rather than for a selection. */
	let assignRow = $state(false);
	let assignee = $state('');
	const membersRead = $derived(
		permissions.includes('can_manage') ? fetchMembers({ projectId }) : null,
	);
	const members = $derived(membersRead?.current?.ok ? membersRead.current.data : null);
	const memberPeople = $derived<People>({ ...contributorPeople, ...people, ...members?.people });
	const assignees = $derived(
		[
			...new Set(
				(members?.members ?? [])
					.filter((m) => m.relation !== 'viewer')
					.map((m) => m.user.replace(/^user:/, '')),
			),
		].sort(),
	);
	function assign(targets: TaskDetail[], to: string): void {
		void eachOf(
			targets,
			(t) => fireTaskEvent({ taskId: t.task_id, event: 'assign', assignee: to }),
			assignWording(personName(to, memberPeople)).done,
			{ row: assignRow },
		);
	}

	function rowEvents(task: TaskDetail): string[] {
		return task.legal_events
			.map((e) => e.event)
			.filter((e) => e !== 'assign' && e !== 'save_draft');
	}
	function replicaLabel(task: TaskDetail): string | null {
		if (!task.replica_of) return null;
		const k = /-r(\d+)$/.exec(task.task_id)?.[1];
		return k ? `Copy ${k} of ${consensusN}` : `Copy of ${task.replica_of}`;
	}
	// What a row is: an item, or on a consensus project one of an item's replicas, each its own task and its own count.
	const rows = $derived(consensusN > 1 ? 'copies' : 'items');
	const day = (iso: string | null | undefined): string => (iso ? formatDay(iso) : '');

	// The table, sorted and paged by the annotator: TanStack renders one page and reports what the person asked for.
	const SORTABLE: readonly Sort[] = [
		'item',
		'state',
		'assignee',
		'submitted',
		'reviewed',
		'sent',
		'sampling',
	];
	const sorting = $derived<SortingState>([{ id: query.sort, desc: query.order === 'desc' }]);
	const pagination = $derived<PaginationState>({
		pageIndex: query.page - 1,
		pageSize: query.size,
	});

	const stateCounts = $derived(listing?.state_counts ?? {});
	/** Each state with how many items it holds under the other filters, in the strip that is also the filter by state. A
	 *  state holding none is not offered, unless it is the one filtered by. */
	const stateItems = $derived(
		TASK_STATES.map((state) => ({
			value: state,
			label: STATE_LABELS[state],
			count: stateCounts[state] ?? 0,
			tone: STATE_TONES[state],
		})).filter((item) => item.count > 0 || query.states.includes(item.value)),
	);
	/** Whether the project's items were seen to stand in more than one state, or in one: the filters may leave one state
	 *  of several, which says nothing of the project. */
	let mixed: boolean | null = null;
	/** Every item in one state, in words; null while they stand in several, or a state is asked for. */
	const alike = $derived.by((): string | null => {
		if (stateItems.length > 1) mixed = true;
		else if (listing && !filtering(query)) mixed = false;
		const only = stateItems[0];
		if (mixed !== false || !only || !listing || query.states.length > 0) return null;
		const n = listing.total;
		return `${n.toLocaleString()} ${n === 1 ? rows.slice(0, -1) + ',' : rows + ', all'} ${only.label.toLowerCase()}`;
	});

	// A column that would say the same on every row is left out, one that would say nothing among them: the suggestions
	// when no item on the page has one, the sampling reason when the project samples nothing, the state the line above
	// says every item is in, who holds, submitted or reviewed an item while nobody has. One the table is sorted by stays,
	// so its order can be read and changed.
	const shortNames = $derived(datasetShortNames(listing?.datasets ?? []));
	const columnVisibility = $derived({
		label: tasks.some((t) => t.prediction.length > 0),
		sampling: sampling !== 'off',
		state: query.sort === 'state' || alike === null || tasks.some((t) => t.auto_acceptance),
		assignee: query.sort === 'assignee' || tasks.some((t) => t.assignee),
		submitted: query.sort === 'submitted' || tasks.some((t) => t.submitted_by),
		reviewed: query.sort === 'reviewed' || tasks.some((t) => t.reviewed_by),
		sent: query.sort === 'sent' || tasks.some((t) => t.sent_at),
	});
	// The dataset and the media kind are said on the item's own line, under its name, where they differ between items.
	const showDataset = $derived((listing?.datasets.length ?? 0) > 1);
	const showMedia = $derived(new Set(tasks.map((t) => t.media.kind)).size > 1);

	const columns: ColumnDef<TaskDetail>[] = [
		selectionColumn<TaskDetail>(),
		{
			id: 'item',
			// The value TanStack needs to offer the sort; the annotator does the sorting.
			accessorFn: (t) => t.task_id,
			header: sortableHeader('Item'),
			cell: ({ row }) => renderSnippet(itemCell, row.original),
			// The column takes the width the others leave (`w-full`), a long title wraps over two lines at most and is cut
			// there, and a line of its own under it says the place in its document, never cut, and the dataset and media
			// kind where they differ between items; the whole name is the tooltip.
			meta: { cellClass: 'w-full min-w-48 whitespace-normal' },
		},
		{
			id: 'label',
			header: 'Suggested',
			enableSorting: false,
			cell: ({ row }) => renderSnippet(labelCell, row.original),
		},
		{
			id: 'sampling',
			// The value TanStack needs to offer the sort; the annotator does the sorting, in the strategy's order.
			accessorFn: (t) => t.sampling?.score?.score ?? t.sampling?.novelty?.novelty ?? -1,
			header: sortableHeader('Sampling'),
			cell: ({ row }) => renderSnippet(samplingCell, row.original),
		},
		{
			id: 'state',
			// The value TanStack needs to offer the sort; the annotator does the sorting.
			accessorFn: (t) => t.state,
			header: sortableHeader('State'),
			cell: ({ row }) => renderSnippet(stateCell, row.original),
		},
		{
			id: 'assignee',
			// The value TanStack needs to offer the sort; the annotator does the sorting.
			accessorFn: (t) => t.assignee ?? '',
			header: sortableHeader('Holder'),
			cell: ({ row }) => renderSnippet(leaseCell, row.original),
		},
		{
			id: 'submitted',
			// The value TanStack needs to offer the sort; the annotator does the sorting.
			accessorFn: (t) => t.submitted_at ?? '',
			header: sortableHeader('Submitted'),
			cell: ({ row }) => renderSnippet(submittedCell, row.original),
		},
		{
			id: 'reviewed',
			// The value TanStack needs to offer the sort; the annotator does the sorting.
			accessorFn: (t) => t.reviewed_at ?? '',
			header: sortableHeader('Reviewed'),
			cell: ({ row }) => renderSnippet(reviewedCell, row.original),
		},
		{
			id: 'sent',
			// The value TanStack needs to offer the sort; the annotator does the sorting.
			accessorFn: (t) => t.sent_at ?? '',
			header: sortableHeader('Sent'),
			cell: ({ row }) => day(row.original.sent_at),
			meta: { cellClass: 'text-xs whitespace-nowrap' },
		},
		{
			id: 'actions',
			header: '',
			enableSorting: false,
			cell: ({ row }) => renderSnippet(actionsCell, row.original),
			// Not pinned: a pinned column draws over the cells that scroll beneath it. The table fits its card with every
			// optional column at 1440 wide (the dataset by its short name, the actions compact), and a narrower window
			// scrolls the whole row, covering nothing.
			meta: { cellClass: 'text-right', headerLabel: 'Actions' },
		},
	];

	const table = createSvelteTable({
		get data() {
			return tasks;
		},
		columns,
		getRowId: (task) => task.task_id,
		state: {
			get sorting() {
				return sorting;
			},
			get columnVisibility() {
				return columnVisibility;
			},
			get pagination() {
				return pagination;
			},
			get rowSelection() {
				return rowSelection;
			},
		},
		get pageCount() {
			return Math.max(1, Math.ceil(matched / query.size));
		},
		manualSorting: true,
		manualPagination: true,
		enableRowSelection: true,
		enableSortingRemoval: false,
		onSortingChange: (u) => {
			const next = typeof u === 'function' ? u(sorting) : u;
			const first = next[0];
			if (!first || !(SORTABLE as readonly string[]).includes(first.id)) return;
			show({ ...query, sort: first.id as Sort, order: first.desc ? 'desc' : 'asc' });
		},
		onPaginationChange: (u) => {
			const next = typeof u === 'function' ? u(pagination) : u;
			if (next.pageSize !== query.size) show({ ...query, size: next.pageSize });
			else show({ ...query, page: next.pageIndex + 1 }, { keepPage: true });
		},
		onRowSelectionChange: (u) => (rowSelection = typeof u === 'function' ? u(rowSelection) : u),
		getCoreRowModel: getCoreRowModel(),
	});

	/** The filter choices: the people who worked here. */
	const holders = $derived(contributors.filter((c) => c.open > 0 || c.submitted > 0));
	const submitters = $derived(contributors.filter((c) => c.submitted > 0));
	const reviewers = $derived(contributors.filter((c) => c.reviewed > 0));
	const byName = (c: Contributor): { value: string; label: string } => ({
		value: c.principal,
		label: personName(c.principal, contributorPeople),
	});
	let peopleOpen = $state(false);
	const DATE_LABELS: Record<(typeof DATE_FIELDS)[number], string> = {
		updated: 'Last moved',
		sent: 'Sent',
		submitted: 'Submitted',
		reviewed: 'Reviewed',
	};
	/** The dates asked for, in words; null for any. */
	const dated = $derived.by((): string | null => {
		const { since, until } = query;
		if (since === null && until === null) return null;
		const between =
			since === null
				? `until ${day(until)}`
				: until === null
					? `from ${day(since)}`
					: since === until
						? day(since)
						: `${day(since)} – ${day(until)}`;
		return `${DATE_LABELS[query.date]} ${between}`;
	});
</script>

{#snippet itemCell(task: TaskDetail)}
	{@const parts = namePartsOf(task)}
	{@const where = corpusText(task)}
	<div class="flex items-center gap-3">
		<ItemThumb {task} />
		<div class="flex min-w-0 flex-col items-start gap-0.5">
			{#if parts}
				<span
					class="flex flex-col"
					title={`${task.source.keys.join(', ')} · task ${task.task_id}\n${parts.title}${parts.sep}${parts.place}`}
				>
					<span class="line-clamp-2 text-sm [overflow-wrap:anywhere]" data-testid="item-title"
						>{parts.title}</span
					>
				</span>
			{:else}
				<span class="font-mono text-xs" title={task.task_id}
					>{task.source.keys.join(', ') || task.task_id}</span
				>
			{/if}
			{#if parts?.place || (showDataset && where) || showMedia}
				<span class="text-muted-foreground flex flex-wrap gap-x-2 text-xs">
					{#if parts?.place}<span class="whitespace-nowrap" data-testid="item-place"
							>{parts.place}</span
						>{/if}
					{#if showDataset && where}<span
							class="max-w-48 truncate font-mono"
							title={where}
							data-testid="item-dataset">{shortNames.get(where) ?? where}</span
						>{/if}
					{#if showMedia}<span data-testid="item-media">{mediaText(task)}</span>{/if}
				</span>
			{/if}
			{#if replicaLabel(task)}
				<span class="flex items-center gap-1">
					<Badge
						variant="outline"
						title="one of {consensusN} people's separate labels of this item"
					>
						{replicaLabel(task)}
					</Badge>
					{#if task.replica_of && adjudications[task.replica_of]?.task_id === task.task_id}
						<Badge title="the copy a manager picked">Picked</Badge>
					{/if}
				</span>
			{/if}
		</div>
	</div>
{/snippet}

{#snippet stateCell(task: TaskDetail)}
	<span class="inline-flex flex-wrap items-center gap-1">
		<StateWord state={task.state} />
		<AutoMark acceptance={task.auto_acceptance} />
	</span>
{/snippet}

{#snippet leaseCell(task: TaskDetail)}
	<LeaseChip task={live.leased(task)} {me} {people} />
{/snippet}

{#snippet submittedCell(task: TaskDetail)}
	{#if task.submitted_by}
		<!-- Who, then when, a line each, so the column is as wide as a name and no wider. -->
		<span class="flex flex-col text-xs">
			<span class="whitespace-nowrap"><PersonName principal={task.submitted_by} {people} /></span>
			<span class="text-muted-foreground whitespace-nowrap">{day(task.submitted_at)}</span>
		</span>
	{/if}
{/snippet}

{#snippet reviewedCell(task: TaskDetail)}
	{#if task.reviewed_by}
		{@const notes = task.review_notes.filter((n) => n.message)}
		{@const latest = notes.at(-1)}
		<span class="flex flex-col text-xs">
			<span class="whitespace-nowrap"
				>{VERDICTS[task.review_action ?? ''] ?? task.review_action ?? 'Reviewed'} by</span
			>
			<span class="whitespace-nowrap"><PersonName principal={task.reviewed_by} {people} /></span>
		</span>
		{#if latest}
			<!-- The notes themselves, by whom, where the item is listed: the latest cut to a line, every note on demand. It
			     fills the cell and adds nothing to the column's width (`w-0 min-w-full`), so a long note never widens the
			     table past its card. -->
			<details class="group mt-0.5 w-0 min-w-full text-xs" data-testid="row-review-note">
				<summary
					class="text-foreground cursor-pointer truncate group-open:whitespace-normal"
					title={notes.map((n) => `${personName(n.by, people)}: ${n.message}`).join('\n')}
				>
					<!-- Open, the list below says every note, the latest among them, so the summary no longer repeats it. -->
					<span class="group-open:hidden"
						>{personName(latest.by, people)}:
						{latest.message}{notes.length > 1 ? ` (${notes.length} notes)` : ''}</span
					>
					<span class="text-muted-foreground hidden group-open:inline"
						>{notes.length === 1 ? 'The note' : `${notes.length} notes`}</span
					>
				</summary>
				<ul class="mt-1 flex flex-col gap-1 whitespace-normal">
					{#each notes as n, i (i)}
						<li class="border-warning border-l-2 pl-1.5 break-words">
							{personName(n.by, people)}:
							{n.message}
						</li>
					{/each}
				</ul>
			</details>
		{/if}
	{/if}
{/snippet}

{#snippet samplingCell(task: TaskDetail)}
	<SamplingReason sampling={task.sampling} strategy={sampling} chosen={task.chosen} />
{/snippet}

{#snippet labelCell(task: TaskDetail)}
	<!-- A SUGGESTED label, not an accepted one: `secondary` keeps a machine's guess from looking like someone's work. -->
	<div class="flex flex-wrap gap-1">
		{#each predictedLabels(task) as label (label)}
			<Chip
				{label}
				title="suggested{task.prediction?.[0]?.source
					? ` (${task.prediction[0].source})`
					: ''} — not reviewed"
			/>
		{/each}
	</div>
{/snippet}

{#snippet actionsCell(task: TaskDetail)}
	{@const assignable = task.legal_events.some((e) => e.event === 'assign')}
	{@const events = rowEvents(task)}
	<!-- The row's one main act is to open the item; everything else is in its menu, what takes it away last and set apart. -->
	<div class="ml-auto flex items-center justify-end gap-1 whitespace-nowrap">
		{#if claimable(task)}
			<Button
				variant="ghost"
				size="sm"
				class="text-foreground"
				disabled={busy !== null}
				aria-label="Annotate {called(task)}"
				title="Claim this item and open it on the labeling canvas"
				onclick={() => void annotate(task)}
			>
				Annotate
			</Button>
		{:else}
			<Button
				variant="ghost"
				size="sm"
				class={canvasVerb(task) === 'View' ? undefined : 'text-foreground'}
				href={canvasHref(task)}
				aria-label="{canvasVerb(task)} {called(task)}"
				title="{canvasVerb(task)}: open this item on the labeling canvas"
			>
				{canvasVerb(task)}
			</Button>
		{/if}
		<DropdownMenu.Root>
			<DropdownMenu.Trigger>
				{#snippet child({ props })}
					<Button
						{...props}
						variant="ghost"
						size="icon-sm"
						data-testid="row-actions"
						aria-label="Actions for {called(task)}"
						title="What can be done with this item"
					>
						<Ellipsis class="size-4" />
					</Button>
				{/snippet}
			</DropdownMenu.Trigger>
			<DropdownMenu.Content align="end" class="min-w-48">
				<DropdownMenu.Item onSelect={() => openQuick(task)}>Look beside the table</DropdownMenu.Item
				>
				{#if claimable(task)}
					<DropdownMenu.Item onSelect={() => look(task)}>View on the canvas</DropdownMenu.Item>
				{/if}
				{#if assignable || events.length > 0 || task.state === 'claimed'}
					<DropdownMenu.Separator />
				{/if}
				{#if assignable}
					<DropdownMenu.Item
						disabled={busy !== null}
						title="assign this item to a named annotator (pinned — the lease never expires)"
						onSelect={() => {
							assignFor = [task];
							assignRow = true;
							assignee = '';
						}}
					>
						{EVENT_LABELS['assign']}
					</DropdownMenu.Item>
				{/if}
				{#each events as event (event)}
					<DropdownMenu.Item
						disabled={busy !== null}
						title={(event === 'accept' || event === 'fix_and_accept') &&
						me !== null &&
						standsBehind(task) === me
							? 'you submitted this — the door refuses a self-review'
							: undefined}
						onSelect={() => {
							if (event === 'request_changes') {
								changesFor = task;
								flagRight = true;
								changesOpen = true;
							} else void fire(task, event);
						}}
					>
						{eventLabel(event, landsIn([task]))}
					</DropdownMenu.Item>
				{/each}
				{#if task.state === 'claimed'}
					<DropdownMenu.Item
						disabled={busy !== null}
						title="read annotations from an Arrow file matching the annotations schema into this item"
						onSelect={() => chooseImport(task)}
					>
						Import annotations…
					</DropdownMenu.Item>
				{/if}
				{#if droppable}
					<DropdownMenu.Separator />
					<DropdownMenu.Item
						variant="destructive"
						disabled={busy !== null}
						onSelect={() =>
							confirmFirst({
								title: `Remove ${called(task)}?`,
								description:
									'It leaves the project, and the work on it that was not published is discarded. The dataset keeps the item.',
								act: 'Remove',
								yes: () => void remove(task),
							})}
					>
						Remove from the project…
					</DropdownMenu.Item>
				{/if}
			</DropdownMenu.Content>
		</DropdownMenu.Root>
	</div>
{/snippet}

{#snippet acts()}
	<div class="ml-auto flex shrink-0 items-center gap-2">
		{#if contributors.length > 0}
			<Button variant="ghost" size="sm" onclick={() => (peopleOpen = true)}>
				<Users class="size-3.5" /> People
				<span class="text-xs tabular-nums">{contributors.length}</span>
			</Button>
		{/if}
		{#if openTo !== null && first}
			{@const opens = first}
			<Button
				size="sm"
				disabled={busy !== null}
				title="Open the first of these items on the labeling canvas, as yours"
				onclick={() => (claimable(opens) ? void annotate(opens) : look(opens))}
			>
				<Play class="size-3.5" /> Start labeling
			</Button>
		{/if}
	</div>
{/snippet}

{#snippet filters()}
	<div class="flex flex-col gap-3" data-testid="queue-filter">
		<!-- Each state with how many items it holds under the other filters: where the work sits, and the filter by state.
		     The pressed states are the address's (`?state=`), so a link, a reload and Back press the same ones. While every
		     item stands in one state there is nothing to choose between: that is said in words before the other filters. -->
		{#if alike === null}
			<div class="flex items-center gap-2">
				{#if !listing}<Skeleton class="h-8 w-64" />{/if}
				<StateStrip
					label="Filter by state"
					size="sm"
					class="-ml-2.5"
					items={stateItems}
					pressed={[...query.states]}
					onPressedChange={(states) => show({ ...query, states: states as TaskState[] })}
				/>
				{@render acts()}
			</div>
		{/if}
		<!-- A filter by person is offered once there is someone to choose. -->
		<div class="flex flex-wrap items-center gap-2">
			{#if alike !== null}
				<p class="mr-2 text-sm">{alike}</p>
			{/if}
			{#if classes.length > 0}
				<Select
					value={query.label ?? ''}
					ariaLabel="Filter by class"
					onValueChange={(v) => show({ ...query, label: v || null })}
					options={[{ value: '', label: 'Any class' }, ...classOptions(classes)]}
				/>
			{/if}
			{#if holders.length > 0 || query.assignee}
				<Select
					value={query.assignee ?? ''}
					ariaLabel="Filter by holder"
					onValueChange={(v) => show({ ...query, assignee: v || null })}
					options={[{ value: '', label: 'Held by anyone' }, ...holders.map(byName)]}
				/>
			{/if}
			{#if submitters.length > 0 || query.submitter}
				<Select
					value={query.submitter ?? ''}
					ariaLabel="Filter by who submitted"
					onValueChange={(v) => show({ ...query, submitter: v || null })}
					options={[{ value: '', label: 'Submitted by anyone' }, ...submitters.map(byName)]}
				/>
			{/if}
			{#if reviewers.length > 0 || query.reviewer}
				<Select
					value={query.reviewer ?? ''}
					ariaLabel="Filter by reviewer"
					onValueChange={(v) => show({ ...query, reviewer: v || null })}
					options={[{ value: '', label: 'Reviewed by anyone' }, ...reviewers.map(byName)]}
				/>
			{/if}
			{#if (listing?.datasets.length ?? 0) > 1 || query.dataset}
				<Select
					value={query.dataset ?? ''}
					ariaLabel="Filter by dataset"
					onValueChange={(v) => show({ ...query, dataset: v || null })}
					options={[
						{ value: '', label: 'Any dataset' },
						...(listing?.datasets ?? []).map((d) => ({ value: d, label: d })),
					]}
				/>
			{/if}
			<Popover.Root>
				<Popover.Trigger>
					{#snippet child({ props })}
						<Button
							{...props}
							variant={dated === null ? 'ghost' : 'secondary'}
							aria-label="Filter by date: {dated ?? 'any date'}"
							><CalendarDays class="size-3.5" />{dated ?? 'Any date'}</Button
						>
					{/snippet}
				</Popover.Trigger>
				<!-- One question in one place: which of an item's dates, and between which days. -->
				<Popover.Content
					align="start"
					class="flex w-auto flex-col gap-2 p-3"
					data-testid="filter-dates"
				>
					<Select
						value={query.date}
						ariaLabel="Which date the range reads"
						onValueChange={(v) => show({ ...query, date: v as ItemQuery['date'] })}
						options={DATE_FIELDS.map((d) => ({ value: d, label: DATE_LABELS[d] }))}
					/>
					<DateRangePicker
						label="{DATE_LABELS[query.date]} between"
						hideLabel
						locale={DATE_LOCALE}
						start={query.since}
						end={query.until}
						onValueChange={({ start, end }) => show({ ...query, since: start, until: end })}
					/>
					<Button
						variant="ghost"
						size="sm"
						class="self-end"
						disabled={dated === null}
						onclick={() => show({ ...query, since: null, until: null })}>Clear the dates</Button
					>
				</Popover.Content>
			</Popover.Root>
			{#if filtering(query)}
				<p class="text-muted-foreground flex items-center gap-2 text-xs" data-testid="filter-count">
					{matched.toLocaleString()} of {(listing?.total ?? 0).toLocaleString()}
					{rows} match.
					<Button
						variant="ghost"
						size="xs"
						data-testid="clear-filter"
						onclick={() =>
							show({ ...DEFAULT_QUERY, sort: query.sort, order: query.order, size: query.size })}
					>
						Clear the filter
					</Button>
				</p>
			{/if}
			{#if alike !== null}{@render acts()}{/if}
		</div>
	</div>
{/snippet}

{#snippet managerPane()}
	<div class="flex min-w-0 flex-col gap-3">
		{#if !(listing && listing.total === 0)}{@render filters()}{/if}
		{#if refusal !== null}
			<Alert
				variant="destructive"
				live="assertive"
				size="sm"
				dismissible
				open
				onOpenChange={() => (refusal = null)}
				{@attach (notice: HTMLElement) => notice.scrollIntoView({ block: 'nearest' })}
				data-testid="queue-notice"
			>
				<CircleAlert aria-hidden="true" />
				<AlertDescription>{refusal}</AlertDescription>
			</Alert>
		{/if}

		{#if answer && !answer.ok}
			<LoadFailure
				what="The project's items could not be read."
				detail={answer.detail}
				status={answer.status}
				hint={ANNOTATOR_HINT}
				onretry={() => void read.refresh()}
			/>
		{:else if listing && listing.total === 0}
			<Empty.Root variant="card" data-testid="queue-empty">
				<Empty.Header>
					<Empty.Media variant="icon"><Inbox /></Empty.Media>
					<Empty.Title>No items yet</Empty.Title>
					<Empty.Description
						>Send items in from a dataset's search results, its atlas or a page of its rows.</Empty.Description
					>
				</Empty.Header>
				<Empty.Content
					><Button size="sm" href={link('/datasets')}>Choose a dataset</Button></Empty.Content
				>
			</Empty.Root>
		{:else if listing && tasks.length === 0}
			<Empty.Root variant="card" size="sm">
				<Empty.Header>
					<Empty.Media variant="icon"><SearchX /></Empty.Media>
					<Empty.Title
						>{filtering(query)
							? 'No items match this filter'
							: openTo !== null
								? 'Nothing is open to your labeling: every item is held by someone, or finished.'
								: 'No items on this page'}</Empty.Title
					>
				</Empty.Header>
			</Empty.Root>
		{:else if view === 'grid'}
			<TaskGrid {tasks} {nameOf} bind:selection={rowSelection} onopen={openQuick} />
		{:else}
			{#if !listing}<p class="sr-only" role="status">Reading the items…</p>{/if}
			<DataTable
				{table}
				loading={!listing}
				refreshing={read.loading}
				onrowclick={openQuick}
				rowLabel={(task) => `Look at ${called(task)} beside the table`}
			/>
		{/if}
		{#if selectedIds.length > 0}
			<div
				class="bg-popover shadow-float animate-in fade-in-0 slide-in-from-bottom-2 sticky bottom-4 z-10 mx-auto flex max-w-full flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-sm duration-(--duration-base)"
				data-testid="bulk-bar"
				role="group"
				aria-label="The selected items"
			>
				<span class="shrink-0 tabular-nums" role="status"
					>{selectedIds.length.toLocaleString()} selected</span
				>
				<!-- SELECT THE REST: an offer, never automatic, so a bulk action never lands on rows nobody looked at unasked. -->
				{#if pageAllSelected && matched > tasks.length && selectedIds.length < Math.min(matched, BULK_CAP)}
					<Button
						variant="link"
						size="sm"
						data-testid="select-all-matching"
						disabled={selectingAll}
						onclick={() => void selectAllMatching()}
					>
						{selectingAll
							? 'Selecting…'
							: `Select all ${Math.min(matched, BULK_CAP).toLocaleString()} matching`}
					</Button>
				{/if}
				<Button variant="ghost" size="sm" data-testid="select-clear" onclick={clearSelection}
					>Clear</Button
				>
				<div
					class="border-border flex flex-wrap items-center justify-end gap-1 border-l pl-2 empty:hidden"
				>
					{#each available as action (action.event)}
						<Button
							variant={action.event === 'accept' ? 'default' : 'secondary'}
							size="sm"
							data-testid="bulk-{action.event}"
							disabled={bulkBusy}
							onclick={() =>
								action.event === 'skip'
									? confirmFirst({
											title: `Skip ${counted(action.count, 'item')}?`,
											description:
												'They leave the queue unlabelled; a manager may put them back with Requeue.',
											act: 'Skip',
											yes: () => void bulkFire('skip'),
										})
									: void bulkFire(action.event)}
						>
							{eventLabel(
								action.event,
								landsIn(targetsFor(selected, selectedIds, action.event)),
							).replace('…', '')}
							{action.count}
						</Button>
					{/each}
					{#if assignable.length > 0}
						<Button
							variant="secondary"
							size="sm"
							data-testid="bulk-assign"
							disabled={bulkBusy}
							onclick={() => {
								assignFor = [...assignable];
								assignRow = false;
								assignee = '';
							}}
						>
							Assign {assignable.length}
						</Button>
					{/if}
					{#if droppable}
						<HoldToConfirm
							variant="destructive"
							size="sm"
							label="Remove {selected.length}"
							howTo="the selected items from the project: hold, or press twice"
							armedName="Press again — remove {selected.length === 1
								? 'the selected item'
								: counted(selected.length, 'item')} from the project"
							confirmedLabel="Removed"
							data-testid="bulk-remove"
							disabled={bulkBusy}
							bind:confirmed={bulkRemoved}
							onConfirm={() => void bulkRemove()}
						/>
					{/if}
				</div>
			</div>
		{/if}
	</div>
{/snippet}

{#snippet quickPane()}
	<QuickView
		bind:open={quickOpen}
		bind:taskId={quickId}
		{tasks}
		{people}
		busy={busy !== null}
		onfire={(task, event) => void fireFromQuick(task, event)}
		{sampling}
		{canvasHref}
		{canvasVerb}
		nameOf={called}
	/>
{/snippet}

{#if quickOpen}
	<ResizableSplit
		storageKey="annotator-queue-quickview"
		initial={0.62}
		minLeft={420}
		minRight={340}
	>
		{#snippet left()}
			{@render managerPane()}
		{/snippet}
		{#snippet right()}
			{@render quickPane()}
		{/snippet}
	</ResizableSplit>
{:else}
	{@render managerPane()}
{/if}

<Dialog.Root
	open={assignFor !== null}
	onOpenChange={(open) => (assignFor = open ? assignFor : null)}
>
	<Dialog.Content class="sm:max-w-sm" data-testid="assign-dialog">
		<Dialog.Title
			>Assign {assignFor?.length === 1
				? 'this item'
				: counted(assignFor?.length ?? 0, 'item')}</Dialog.Title
		>
		<Dialog.Description>
			The person holds each with a pinned lease (it never expires) until they submit or release it.
			Each item is assigned on its own: a refusal on one leaves the rest alone.
		</Dialog.Description>
		{#if members?.authorization_off}
			<p class="text-muted-foreground text-sm" data-testid="assign-authorization-off">
				Authorization is off in this deployment, so the project has no members to choose from:
				everyone holds every role. Name the person by their principal.
			</p>
		{/if}
		<form
			class="flex flex-col gap-3"
			onsubmit={(e) => {
				e.preventDefault();
				const targets = assignFor;
				assignFor = null;
				if (targets && assignee.trim()) assign(targets, assignee.trim());
			}}
		>
			{#if assignees.length > 0}
				<Select
					bind:value={assignee}
					ariaLabel="Who takes the items"
					options={[
						{ value: '', label: 'Choose a member…' },
						...assignees.map((u) => ({ value: u, label: personName(u, memberPeople) })),
					]}
				/>
			{/if}
			<Input
				bind:value={assignee}
				aria-label="Their principal"
				placeholder={assignees.length > 0
					? 'or their principal (idp~subject)'
					: 'Their principal (idp~subject)'}
			/>
			<div class="flex justify-end gap-2">
				<Button type="button" variant="secondary" onclick={() => (assignFor = null)}>Cancel</Button>
				<Button type="submit" disabled={!assignee.trim()}>Assign</Button>
			</div>
		</form>
	</Dialog.Content>
</Dialog.Root>

<!-- One file field for the whole table (`chooseImport`). -->
<input
	bind:this={importInput}
	type="file"
	accept=".arrow,.ipc,application/vnd.apache.arrow.stream"
	class="hidden"
	aria-hidden="true"
	tabindex="-1"
	onchange={(e) => void importChosen(e)}
/>

<AlertDialog.Root bind:open={askOpen}>
	<AlertDialog.Content>
		<AlertDialog.Title>{asked$?.title}</AlertDialog.Title>
		<AlertDialog.Description>{asked$?.description}</AlertDialog.Description>
		<div class="flex justify-end gap-2">
			<AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
			<AlertDialog.Action
				class={buttonVariants({ variant: 'destructive' })}
				onclick={() => {
					askOpen = false;
					asked$?.yes();
				}}>{asked$?.act}</AlertDialog.Action
			>
		</div>
	</AlertDialog.Content>
</AlertDialog.Root>

<!-- Who does the work, beside the list it is about. -->
<Sheet.Root bind:open={peopleOpen}>
	<Sheet.Content class="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
		<Sheet.Header>
			<Sheet.Title>People</Sheet.Title>
			<Sheet.Description>Each person's part over every item of the project.</Sheet.Description>
		</Sheet.Header>
		<div class="overflow-y-auto px-4 pb-4">
			<AnnotatorMetrics rows={contributors} people={contributorPeople} />
		</div>
	</Sheet.Content>
</Sheet.Root>

{#snippet judgeQuestion()}
	<JudgeQuestion bind:agreed={flagRight} />
{/snippet}

<SendBackDialog
	bind:open={changesOpen}
	title="Send back {changesFor ? called(changesFor) : 'the item'}"
	description="The note travels with the item to its annotator: say what should change."
	placeholder="e.g. The stamp in the corner is unlabelled."
	testid="items-send-back"
	question={changesFlagged ? judgeQuestion : undefined}
	onsend={(message) => {
		const task = changesFor;
		const wrong = changesFlagged && !flagRight;
		changesFor = null;
		if (task)
			void fire(task, 'request_changes', { message, ...(wrong ? { judge_agreed: false } : {}) });
	}}
/>
