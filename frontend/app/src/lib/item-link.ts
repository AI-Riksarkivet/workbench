/**
 * The two links between a task and its item in Explore, and the link to the item that shows what a class means, the only
 * way Annotate and Explore reach each other: a URL, never an import (`frontend/.oxlintrc.json`).
 *
 * TO EXPLORE: the item's dataset page opened on the item's row, as any link to a row is (`#lib/dock/link.ts`: `row`
 * once per part of the item's key, `table`, the search whose table it is a row of where that is not the default, and `t`,
 * the moment of a recording the row starts at), carrying the project, the task and the canvas's pass it came from. The
 * link is navigation only: the dataset page reads the dataset as the person, as it does from any link.
 *
 * BACK TO THE TASK: built from the `project`, `task` and `pass` parameters, the ids held to the shape of an id the
 * annotator mints and placed as segments of the task page's route, the pass one of the canvas's own. Nothing in the
 * address is followed as a URL, so no value written there can send the person to another page than a task's, nor to
 * another origin.
 */
import type { DatasetView } from '@workbench/explorer-api/descriptor';
import { resolve } from '$app/paths';
import { qualifiedTable } from './qualified-table.ts';

/** A project's or a task's id, as one route segment carries it: the annotator's ids are hex, the suite's are words. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The walks the labeling canvas steps through (`?pass=`): the reader's claims, a browse, or a review. */
export const PASSES = ['label', 'browse', 'review'] as const;
export type Pass = (typeof PASSES)[number];

const isPass = (value: string | null): value is Pass =>
	value !== null && (PASSES as readonly string[]).includes(value);

/** The parameters the link to Explore adds for the way back; the dataset page drops them once it no longer offers it. */
export const ORIGIN_PARAMS = ['task', 'pass'] as const;

/** The task a page was opened from, and the canvas's pass it was walked in. */
export interface TaskOrigin {
	project: string;
	task: string;
	pass: Pass;
}

/**
 * The parts of a unit's key path (`source.keys[0]`): its document's key, then the rest of its own, each percent-encoded
 * and joined with `/` (the explorer's `DatasetView.keyPath`). A part that does not decode is kept as it is.
 */
export function unitKeyParts(unitKey: string | undefined): string[] {
	if (!unitKey) return [];
	return unitKey.split('/').map((part) => {
		try {
			return decodeURIComponent(part);
		} catch {
			return part;
		}
	});
}

/** One item of a dataset, as a class names the one that shows it: the dataset's id, and the item's key path in it. */
export interface NamedItem {
	dataset: string;
	key: string;
	/** The search whose table the item is a row of, by its name, where it is not the dataset's default. */
	table?: string | null | undefined;
}

/** The search of a dataset whose rows `table`, by its qualified name, holds, as an address names it (`?table=`): null for
 *  its default search's table and for one none of its searches lists. */
export function searchOfTable(
	view: Pick<DatasetView, 'id' | 'searchTables' | 'searchTable'>,
	table: string | null,
): string | null {
	const own = view.searchTables.find((s) => qualifiedTable(view.id, s.row_table) === table);
	return own === undefined || own.row_table === view.searchTable(null)?.row_table ? null : own.name;
}

/** The dataset page opened on `item`. */
export function itemHref({ dataset, key, table }: NamedItem): string {
	const params = new URLSearchParams(unitKeyParts(key).map((part) => ['row', part]));
	if (table) params.set('table', table);
	return `${resolve('/datasets/[id]', { id: encodeURIComponent(dataset) })}?${params}`;
}

/** The item a link of this workbench (`origin`) opens in Explore, as a person copies it from the address bar; null for
 *  anything else. What it names is kept, never the link, so it is opened as `itemHref` builds it. */
export function itemOfLink(text: string, origin: string): NamedItem | null {
	const url = URL.parse(text.trim());
	const page = resolve('/datasets/[id]', { id: 'x' }).slice(0, -1);
	if (url === null || url.origin !== origin || !url.pathname.startsWith(page)) return null;
	const [dataset = '', ...rest] = unitKeyParts(url.pathname.slice(page.length));
	const row = url.searchParams.getAll('row');
	if (dataset === '' || rest.length > 0 || row.length === 0 || row.includes('')) return null;
	const table = url.searchParams.get('table');
	return { dataset, key: row.map(encodeURIComponent).join('/'), ...(table ? { table } : {}) };
}

/** The dataset page opened on the item `unitKey` names among the rows of the search `table` (null: the default's), at `t` seconds into its recording where it has one, carrying
 *  the task it is opened from; null for a key naming no row or a task whose ids a route segment cannot carry. */
export function exploreItemHref(
	dataset: string,
	unitKey: string,
	table: string | null,
	from: TaskOrigin,
	t: number | null,
): string | null {
	const parts = unitKeyParts(unitKey);
	if (parts.length === 0 || parts[0] === '' || !ID.test(from.project) || !ID.test(from.task))
		return null;
	const params = new URLSearchParams();
	for (const part of parts) params.append('row', part);
	if (table !== null) params.set('table', table);
	// As the dock's own links write it (`writeDockLink`).
	if (t !== null && Number.isFinite(t) && t >= 0)
		params.set('t', String(Math.round(t * 100) / 100));
	params.set('project', from.project);
	params.set('task', from.task);
	if (from.pass !== 'label') params.set('pass', from.pass);
	return `${resolve('/datasets/[id]', { id: encodeURIComponent(dataset) })}?${params}`;
}

/** The task an Explore page was opened from, when its address names one in the shape an id has; null otherwise. A pass
 *  the canvas does not walk reads as its default, the reader's claims. */
export function taskOrigin(params: Pick<URLSearchParams, 'get'>): TaskOrigin | null {
	const project = params.get('project');
	const task = params.get('task');
	const pass = params.get('pass');
	return project !== null && task !== null && ID.test(project) && ID.test(task)
		? { project, task, pass: isPass(pass) ? pass : 'label' }
		: null;
}

/** The labeling page of the task `origin` names, in its project, on the pass it was walked in. */
export function taskHref(origin: TaskOrigin): string {
	const path = resolve('/projects/[project]/tasks/[task]', {
		project: origin.project,
		task: origin.task,
	});
	return origin.pass === 'label' ? path : `${path}?${new URLSearchParams({ pass: origin.pass })}`;
}
