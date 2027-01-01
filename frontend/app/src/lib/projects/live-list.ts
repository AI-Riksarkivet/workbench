/**
 * A page of a project's items kept as they are while other people work in the project (ADR 0054): each change the live
 * feed tells (`#lib/api/live.svelte.ts`) is read for the items it names, never for the whole page again.
 *
 * A change concerns the page when its item is on it, or may now belong on it: the item's state and holder, which the
 * change carries, pass the page's filter, and the page holds every item of it with room for more (on any other page,
 * which item comes next is the whole read's to say). Those items are asked for by name under the page's own
 * filter, so what comes back is what the page would hold of them: one that no longer matches leaves, one that now does
 * takes its place. A change that concerns nothing on the page asks nothing. A renewed lease is shown from the change.
 *
 * What only the whole page says is then out of date, where it holds not every item of its filter (how many match, which
 * item comes next), or where it counts the items in each state (`counts`), since a change does not say which state an item
 * came from: the page is `behind`, and is read whole when `catchUp` is called, which its owner does seldom.
 */
import { SvelteMap } from 'svelte/reactivity';
import type { LiveChange } from '#lib/api/live.svelte.ts';
import { MAX_NAMED_TASKS, namedTasks, type ItemsAsked } from '#lib/api/projects.api.ts';
import type { TaskDetail, TaskListing } from '#lib/api/projects.types.ts';
import type { ApiResult } from '#lib/api/client.ts';
import type { Query } from '#lib/reads.svelte.ts';

/** Whether an item the change says is now in this state, held by this person, may be one `filter` (the door's own
 *  query) matches. What a change does not say (a class, a dataset) is the annotator's to judge. */
function mayMatch(filter: URLSearchParams, change: LiveChange): boolean {
	if (change.state === undefined) return true;
	const states = filter.getAll('state');
	const assignee = filter.get('assignee');
	// Open to somebody's labeling (`TaskFilter.open_to`): their own claims, and what nobody holds.
	const openTo = filter.get('open_to');
	if (
		openTo !== null &&
		!['unassigned', 'changes_requested'].includes(change.state) &&
		!(change.state === 'claimed' && change.assignee === openTo)
	)
		return false;
	return (
		(states.length === 0 || states.includes(change.state)) &&
		(assignee === null || assignee === (change.assignee ?? null))
	);
}

/** Whether an item that left the page is still counted among the states there, in the one it is in now: it left for its
 *  state alone, since the counts are of every state under the page's other filters. */
function stillCounted(filter: URLSearchParams, change: LiveChange): boolean {
	const others = new URLSearchParams(filter);
	others.delete('state');
	return change.state !== undefined && mayMatch(others, change);
}

/** `listing` with the items `asked` by name as `now` answers them: one it does not answer has left the page. With
 *  `whole`, every item of the page was asked for, and the page is what came back, in its order. */
function amended(
	listing: TaskListing,
	now: TaskListing,
	changes: Map<string, LiveChange>,
	{ whole, limit, filter }: { whole: boolean; limit: number; filter: URLSearchParams },
): TaskListing {
	const before = listing.details ?? [];
	const answered = new Map((now.details ?? []).map((task) => [task.task_id, task]));
	// Sampling's numbers and the place they gave an item are counted over the whole filter, so they stay as the page read them.
	const shown = new Map(before.map((task) => [task.task_id, task.sampling]));
	const as = (task: TaskDetail): TaskDetail =>
		shown.has(task.task_id) ? { ...task, sampling: shown.get(task.task_id) } : task;
	const after = whole
		? [...answered.values()].slice(0, limit).map(as)
		: before.flatMap((task) => {
				if (!changes.has(task.task_id)) return [task];
				const next = answered.get(task.task_id);
				return next ? [as(next)] : [];
			});
	const states = { ...listing.state_counts };
	for (const task of before) {
		const change = changes.get(task.task_id);
		if (change === undefined) continue;
		const next =
			answered.get(task.task_id)?.state ??
			(stillCounted(filter, change) ? change.state : undefined);
		if (next === task.state) continue;
		states[task.state] = Math.max(0, (states[task.state] ?? 0) - 1);
		if (next !== undefined) states[next] = (states[next] ?? 0) + 1;
	}
	return {
		...listing,
		details: after,
		matched: whole
			? now.matched
			: Math.max(after.length, listing.matched + after.length - before.length),
		state_counts: states,
		people: { ...listing.people, ...now.people },
	};
}

/** After its items were asked for, a page waits this many times as long as the answer took before it asks for more, and at
 *  most this long: a hundred open pages take what the annotator has to spare, never what somebody's save waits for. */
const REST = 10;
const MOST_REST_MS = 5_000;

/** The page shown: its read, what it was asked by, and whether it shows how many items are in each state. */
interface PageShown {
	read: Query<ApiResult<TaskListing>>;
	asked: ItemsAsked;
	counts?: boolean;
}

export class LiveList {
	readonly #page: () => PageShown;
	#waiting = new Map<string, LiveChange>();
	#asking = false;
	#behind = false;
	/** Until when each claim a change renewed now runs. */
	readonly #leases = new SvelteMap<string, string>();

	constructor(page: () => PageShown) {
		this.#page = page;
	}

	/** Show what `changes` did to the page's items. */
	tell(changes: LiveChange[]): void {
		for (const change of changes) {
			if (change.task === undefined) continue;
			if (change.renewed) {
				if (change.lease_expires_at) this.#leases.set(change.task, change.lease_expires_at);
				continue;
			}
			// A save of an item's work says nothing of its record, so it never hides what was told of that.
			const told = this.#waiting.get(change.task);
			this.#waiting.set(change.task, change.kind === 'draft' && told ? told : change);
		}
		if (!this.#asking && this.#waiting.size > 0) void this.#ask();
	}

	/** Read the page whole again, if a change left what it says of the rest of its filter out of date. */
	catchUp(): void {
		if (!this.#behind) return;
		this.#behind = false;
		void this.#page().read.reread();
	}

	/** `task` with its lease as it was last renewed. */
	leased(task: TaskDetail): TaskDetail {
		const renewed = this.#leases.get(task.task_id);
		if (!renewed || !task.lease_expires_at) return task;
		return Date.parse(renewed) > Date.parse(task.lease_expires_at)
			? { ...task, lease_expires_at: renewed }
			: task;
	}

	async #ask(): Promise<void> {
		this.#asking = true;
		try {
			while (this.#waiting.size > 0) {
				const page = this.#page();
				const changes = this.#waiting;
				this.#waiting = new Map();
				const asked = performance.now();
				await this.#amend(page, changes);
				const took = performance.now() - asked;
				await new Promise((rested) => setTimeout(rested, Math.min(MOST_REST_MS, REST * took)));
			}
		} finally {
			this.#asking = false;
		}
	}

	async #amend(
		{ read, asked, counts = false }: PageShown,
		changes: Map<string, LiveChange>,
	): Promise<void> {
		// An answer amends the page it was asked beside: where the page was read again meanwhile, which of the two is the
		// newer is not known, and the items are asked for once more.
		for (let attempt = 0; attempt < 3; attempt += 1) {
			if (read.loading) await read.catch(() => {});
			const before = read.current;
			if (!before?.ok) break;
			const limit = asked.limit ?? 25;
			const details = before.data.details ?? [];
			const shown = new Set(details.map((task) => task.task_id));
			const filter = new URLSearchParams(asked.filter);
			const all = (asked.offset ?? 0) === 0 && before.data.matched <= details.length;
			const room = all && details.length < limit && !asked.similarTo;
			const elsewhere = [...changes.values()].filter((change) => !shown.has(change.task ?? ''));
			const belonging = elsewhere.filter((change) => mayMatch(filter, change));
			const joining = room ? belonging : [];
			if (
				elsewhere.some(({ kind }) => kind === 'task') &&
				(counts || !all || (!room && belonging.length > 0))
			)
				this.#behind = true;
			const on = [...changes.keys()].filter((id) => shown.has(id));
			if (on.length === 0 && joining.length === 0) return;
			const whole = joining.length > 0;
			const named = whole ? [...shown, ...joining.map((change) => change.task ?? '')] : on;
			if (named.length > MAX_NAMED_TASKS) break;
			const now = await namedTasks(asked, named);
			if (!now.ok) break;
			if (read.loading || read.current !== before) continue;
			const next = amended(before.data, now.data, changes, { whole, limit, filter });
			if (
				next.details?.length !== details.length &&
				(counts || !all || next.matched > (next.details?.length ?? 0))
			)
				this.#behind = true;
			read.current = { ok: true, data: next };
			return;
		}
		await read.reread().catch(() => {});
	}
}
