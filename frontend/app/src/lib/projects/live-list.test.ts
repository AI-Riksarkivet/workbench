import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// A page of a project's items told what other people did, against a door that holds the project's items and answers a
// listing as the annotator does: by state, by whom it is open to and by name, in the order the items were sent.

const asked = vi.hoisted(() => ({ urls: [] as string[] }));
const items = vi.hoisted(() => new Map<string, Record<string, unknown>>());
/** What the next answers wait for, in the order they are asked. */
const held = vi.hoisted(() => [] as Promise<void>[]);
vi.mock('#lib/api/client.ts', async (original) => ({
	...(await original<typeof import('#lib/api/client.ts')>()),
	readJSON: async (url: string) => {
		asked.urls.push(url);
		const params = new URL(url, 'http://app').searchParams;
		const named = params.getAll('task');
		const states = params.getAll('state');
		const openTo = params.get('open_to');
		const others = [...items.values()].filter(
			(t) =>
				(named.length === 0 || named.includes(t['task_id'] as string)) &&
				(openTo === null || t['assignee'] === null || t['assignee'] === openTo),
		);
		const matched = others.filter(
			(t) => states.length === 0 || states.includes(t['state'] as string),
		);
		const state_counts: Record<string, number> = {};
		for (const t of others)
			state_counts[t['state'] as string] = (state_counts[t['state'] as string] ?? 0) + 1;
		const from = Number(params.get('offset') ?? 0);
		const details = matched.slice(from, from + Number(params.get('limit')));
		await held.shift();
		return {
			ok: true,
			data: {
				counts: {},
				total: others.length,
				terminal: 0,
				may_publish: false,
				details,
				matched: matched.length,
				state_counts,
				people: {},
			},
		};
	},
}));

import { pageTasks, type ItemsAsked } from '#lib/api/projects.api.ts';
import type { TaskDetail } from '#lib/api/projects.types.ts';
import { setServices } from '#lib/api/services.ts';
import { LiveList } from './live-list.ts';

setServices({ annotator: '/api/annotator', viewer: '/api/viewer' } as Parameters<
	typeof setServices
>[0]);

const put = (
	task_id: string,
	state: string,
	assignee: string | null = null,
	more: Record<string, unknown> = {},
): void => void items.set(task_id, { task_id, state, assignee, ...more });

let projects = 0;
/** A page of a project of this test's own, read once; `lines` is what it shows. */
async function shown({ counts = false, ...page }: Partial<ItemsAsked> & { counts?: boolean }) {
	const listed = { projectId: `p${(projects += 1)}`, ...page };
	const read = pageTasks(listed);
	await read;
	asked.urls.length = 0;
	const list = new LiveList(() => ({ read, asked: listed, counts }));
	const data = () => (read.current?.ok ? read.current.data : null);
	return {
		list,
		read,
		data,
		lines: () => data()?.details?.map((t) => `${t.task_id}:${t.state}`),
		/** The items each request since the page was read named; none: the whole page. */
		named: () => asked.urls.map((url) => new URL(url, 'http://app').searchParams.getAll('task')),
	};
}

beforeEach(() => items.clear());
afterEach(() => void (held.length = 0));

it('reads the one item a change names, and nothing for an item of another page or a renewed lease', async () => {
	for (const id of ['t1', 't2', 't3', 't4']) put(id, 'unassigned');
	const page = await shown({ limit: 2 });

	put('t2', 'claimed', 'bob');
	page.list.tell([
		{ kind: 'task', task: 't2', state: 'claimed', assignee: 'bob' },
		{ kind: 'task', task: 't4', state: 'claimed', assignee: 'bob' },
		{ kind: 'task', task: 't1', state: 'claimed', assignee: 'ann', renewed: true },
	]);

	await expect.poll(page.lines).toEqual(['t1:unassigned', 't2:claimed']);
	expect(page.named()).toEqual([['t2']]);
	expect(page.data()).toMatchObject({
		total: 4,
		matched: 4,
		state_counts: { unassigned: 3, claimed: 1 },
	});

	// What t4 did moved the counts alone: the page is read whole once its owner says so, and only then.
	page.list.catchUp();
	await expect.poll(page.named).toEqual([['t2'], []]);
	page.list.catchUp();
	expect(page.named()).toHaveLength(2);
});

it('takes an item its filter now matches into its place, and lets go of one it no longer does', async () => {
	put('t1', 'claimed', 'ann');
	put('t2', 'in_review');
	put('t3', 'claimed', 'bob');
	const page = await shown({ filter: 'state=in_review', limit: 10 });

	put('t1', 'in_review');
	page.list.tell([{ kind: 'task', task: 't1', state: 'in_review' }]);
	await expect.poll(page.lines).toEqual(['t1:in_review', 't2:in_review']);

	put('t2', 'accepted');
	page.list.tell([
		{ kind: 'task', task: 't2', state: 'accepted' },
		{ kind: 'task', task: 't3', state: 'unassigned' },
	]);
	await expect.poll(page.lines).toEqual(['t1:in_review']);
	expect(page.data()?.matched).toBe(1);
	// Every request named what it asked for, and t3, which no filter of this page matches, was never asked for.
	expect(page.named()).toEqual([['t2', 't1'], ['t2']]);
});

it('counts again the items in each state once one it did not hold changed, whether that one joins it or not', async () => {
	put('t1', 'claimed', 'ann');
	put('t2', 'in_review');
	put('t3', 'claimed', 'bob');
	const page = await shown({ filter: 'state=in_review', limit: 10, counts: true });

	put('t1', 'in_review');
	page.list.tell([{ kind: 'task', task: 't1', state: 'in_review' }]);
	await expect.poll(page.lines).toEqual(['t1:in_review', 't2:in_review']);
	page.list.catchUp();
	await expect.poll(() => page.data()?.state_counts).toEqual({ in_review: 2, claimed: 1 });

	put('t3', 'unassigned');
	page.list.tell([{ kind: 'task', task: 't3', state: 'unassigned' }]);
	await expect
		.poll(() => {
			page.list.catchUp();
			return page.data()?.state_counts;
		})
		.toEqual({ in_review: 2, unassigned: 1 });
});

it('counts an item that is no longer the reader’s to label in no state of their list', async () => {
	for (const id of ['t1', 't2']) put(id, 'unassigned');
	const page = await shown({ filter: 'open_to=ann', limit: 10, counts: true });

	put('t1', 'claimed', 'bob');
	page.list.tell([{ kind: 'task', task: 't1', state: 'claimed', assignee: 'bob' }]);

	await expect.poll(page.lines).toEqual(['t2:unassigned']);
	expect(page.data()).toMatchObject({ matched: 1, state_counts: { unassigned: 1 } });
	expect(page.data()?.state_counts).not.toHaveProperty('claimed');
});

it('shows no item of an earlier page on a later one that has room', async () => {
	for (const id of ['t1', 't2', 't3']) put(id, 'unassigned');
	const page = await shown({ limit: 2, offset: 2 });

	put('t1', 'claimed', 'bob');
	put('t3', 'claimed', 'bob');
	page.list.tell([
		{ kind: 'task', task: 't1', state: 'claimed', assignee: 'bob' },
		{ kind: 'task', task: 't3', state: 'claimed', assignee: 'bob' },
	]);

	await expect.poll(page.lines).toEqual(['t3:claimed']);
	expect(page.named()).toEqual([['t3']]);
});

it('is read whole for what a full page cannot show: an item that now belongs to its list, and the next one once one left', async () => {
	for (const id of ['t1', 't2']) put(id, 'in_review');
	put('t3', 'claimed', 'ann');
	const page = await shown({ filter: 'state=in_review', limit: 2 });

	put('t3', 'in_review');
	page.list.tell([{ kind: 'task', task: 't3', state: 'in_review' }]);
	page.list.catchUp();
	await expect.poll(() => page.data()?.matched).toBe(3);

	put('t1', 'accepted');
	page.list.tell([{ kind: 'task', task: 't1', state: 'accepted' }]);
	await expect.poll(page.lines).toEqual(['t2:in_review']);
	page.list.catchUp();
	await expect.poll(page.lines).toEqual(['t2:in_review', 't3:in_review']);
});

it('keeps the place sampling gave an item over the whole list when its name alone is asked for', async () => {
	put('t1', 'unassigned', null, { sampling: { place: 7 } });
	const page = await shown({ limit: 10 });

	put('t1', 'claimed', 'bob', { sampling: { place: 1 } });
	page.list.tell([{ kind: 'task', task: 't1', state: 'claimed', assignee: 'bob' }]);

	await expect.poll(page.lines).toEqual(['t1:claimed']);
	expect(page.data()?.details?.[0]).toMatchObject({ sampling: { place: 7 } });
});

it('shows a renewed lease, and never one that ends sooner than what was read', async () => {
	const held = { task_id: 't1', lease_expires_at: '2027-01-01T10:00:00Z' } as TaskDetail;
	const page = await shown({ limit: 10 });
	const renew = (lease_expires_at: string) =>
		page.list.tell([{ kind: 'task', task: 't1', renewed: true, lease_expires_at }]);

	renew('2027-01-01T09:00:00Z');
	expect(page.list.leased(held).lease_expires_at).toBe('2027-01-01T10:00:00Z');
	renew('2027-01-01T11:00:00Z');
	expect(page.list.leased(held).lease_expires_at).toBe('2027-01-01T11:00:00Z');
	expect(page.named()).toEqual([]);
});

it('remembers what an item’s record became when a save of its work is told after it', async () => {
	for (const id of ['t1', 't2']) put(id, 'unassigned');
	const page = await shown({ filter: 'state=unassigned', limit: 10 });

	page.list.tell([
		{ kind: 'task', task: 't9', state: 'claimed', assignee: 'bob' },
		{ kind: 'draft', task: 't9', revision: 1 },
		{ kind: 'task', task: 't1', state: 'claimed', assignee: 'bob' },
	]);

	// t9 is claimed, so this list of unassigned items never asks for it; its save alone would not have said so.
	await expect.poll(page.named).toEqual([['t1']]);
});

it('is read whole when more items changed than a request may name', async () => {
	const ids = Array.from({ length: 201 }, (_, n) => `t${n}`);
	for (const id of ids) put(id, 'unassigned');
	const page = await shown({ limit: 300 });

	page.list.tell(ids.map((task) => ({ kind: 'task', task, state: 'claimed', assignee: 'bob' })));

	await expect.poll(page.named).toEqual([[]]);
});

it('never lays an answer over a page read since it was asked', async () => {
	put('t1', 'unassigned');
	const page = await shown({ limit: 10 });
	const answer = Promise.withResolvers<void>();

	put('t1', 'claimed', 'bob');
	held.push(answer.promise);
	page.list.tell([{ kind: 'task', task: 't1', state: 'claimed', assignee: 'bob' }]);
	await expect.poll(page.named).toEqual([['t1']]);
	put('t1', 'in_review');
	await page.read.refresh();
	answer.resolve();

	await expect.poll(page.named).toEqual([['t1'], [], ['t1']]);
	expect(page.lines()).toEqual(['t1:in_review']);
});

it('asks for what becomes open to the reader’s labeling, and for nothing another person takes', async () => {
	put('t1', 'unassigned');
	const page = await shown({ filter: 'open_to=ann', limit: 10 });

	page.list.tell([
		{ kind: 'task', task: 't2', state: 'claimed', assignee: 'bob' },
		{ kind: 'task', task: 't3', state: 'changes_requested', assignee: 'bob' },
		{ kind: 'task', task: 't4', state: 'claimed', assignee: 'ann' },
	]);

	await expect.poll(page.named).toEqual([['t1', 't3', 't4']]);
});

it('asks less often the longer its answers take, and shows then all it was told meanwhile', async () => {
	for (const id of ['t1', 't2', 't3']) put(id, 'unassigned');
	const page = await shown({ limit: 10 });
	vi.useFakeTimers();
	try {
		held.push(new Promise((answered) => setTimeout(answered, 200)));
		page.list.tell([{ kind: 'task', task: 't1', state: 'claimed', assignee: 'bob' }]);
		await vi.advanceTimersByTimeAsync(200);
		page.list.tell([{ kind: 'task', task: 't2', state: 'claimed', assignee: 'bob' }]);
		page.list.tell([{ kind: 'task', task: 't3', state: 'claimed', assignee: 'bob' }]);

		await vi.advanceTimersByTimeAsync(1_900);
		expect(page.named()).toEqual([['t1']]);
		await vi.advanceTimersByTimeAsync(200);
		expect(page.named()).toEqual([['t1'], ['t2', 't3']]);
	} finally {
		vi.useRealTimers();
	}
});
