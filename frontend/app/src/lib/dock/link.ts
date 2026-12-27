/**
 * A dataset page's link: what a person sees, written into the page's address so the link shows the same
 * to whoever opens it, and a reload shows it again. The dock's arrangement itself is the person's (kept in
 * this browser, `#lib/dock/store.ts`); the link carries what it must for another person to land on the
 * same view, and nothing that is a credential or a preference:
 *
 * - `q`, `mode`: the search; `where`, once each: what filters the dataset's items or a plain table's rows
 *   (`#lib/explore/filters/filters.ts`; a topic chosen in the tree is one of them); `only`: `1` while the map draws
 *   nothing but what they and the search find;
 * - `row`, once per field an item is named by (`DatasetView.keyFields`: the opened row's document, then the rest of its
 *   key), and `t` (the moment of a recording it opened at); `doc` with `t` names a moment of a document alone;
 * - `entity`: the id of the knowledge graph's selected node, whose rows are listed where the link names no words,
 *   narrowed by its filters;
 * - `thumbs`: `1` while the atlas draws its points as their pictures (`crossFilter.picturesOn`), and beside it
 *   `at`: `points` while those pictures are drawn at their points rather than on the grid, absent (and any other
 *   value read) for the grid (`crossFilter.picturePlacement`);
 * - `labels`, once per publish whose labels are shown on the items (`#lib/explore/published-labels.ts`): its id;
 * - `panel`, once per panel shown, each brought in front when the link is opened; `max`: the panel maximized;
 * - a table nobody stamped: the Atlas, Graph and Tree set-ups (`#lib/plain/setup.ts`, `ax`, `gs`, `tn`, …), so a
 *   link draws what its sender drew on a browser that never saved it, and `node` with `nodeof` (`graph` or
 *   `tree`): the node whose rows the Rows panel lists. A set-up that does not validate, or is longer than a
 *   link should carry, is left out and `setupProblem` says why.
 *
 * What a query's answer lit is in no address, as no query is; a saved view keeps it.
 *
 * A list is the parameter repeated rather than one value joined by a separator, so no value needs a
 * separator escaped and the query stays as `URLSearchParams` writes it.
 *
 * Every other parameter (`project`, `table`) is the page's own and is kept as it is. So is `perf`, the performance
 * readout's switch (`@workbench/gpu/perf`): read once when the app starts, it is not a part of the view, so it is never
 * read here, never written into a saved view (which keeps a `DockLink`) or a shared view's link (which names the view
 * alone), and never stripped from the address it was typed into. Pure, so the round trip is testable without a
 * browser.
 */
import { readSetups, SETUP_PARAMS, writeSetups, type Setups } from '#lib/plain/setup.ts';
import { FILTER_PARAM, readFilters, writeFilters } from '#lib/explore/filters/filters.ts';
import type { RowFilter } from '@workbench/explorer-api/row-filters';
import { LABELS_PARAM, readPublishIds } from '#lib/explore/published-labels.ts';
import type { ThumbPlacement } from '@workbench/atlas';
import { readPlacement } from '#lib/atlas/pictures.ts';
import { isPanelId, type PanelId } from './layout.ts';

/** The node a plain table's rows are filtered to: picked in its graph or drilled in its tree. */
export interface LinkedNode {
	of: 'graph' | 'tree';
	id: string;
}

/** The longest node key a link carries: the viewer's own bound on a tree node's key (`TreeNodeQuery.key`), the
 *  longer of its two (a graph node's typed key is at most 258 characters). */
const MAX_NODE = 3072;

export interface DockLink {
	q: string | null;
	mode: string | null;
	/** The opened row's key, a value for each of its view's `keyFields`. */
	row: string[] | null;
	doc: string | null;
	t: number | null;
	entity: string | null;
	/** Whether the atlas draws its points as their pictures. */
	thumbs: boolean;
	/** Where those pictures are drawn; written only while they are. */
	placement: ThumbPlacement;
	/** The ids of the publishes of labels shown on the items. */
	labels: readonly string[];
	panels: PanelId[];
	max: PanelId | null;
	setups: Setups;
	node: LinkedNode | null;
	/** What the items, or a plain table's rows, are narrowed by. */
	filters: readonly RowFilter[];
	/** Whether the map draws only what the search and the filters find. */
	only: boolean;
	/** Why a link's set-up was left out; never written. */
	setupProblem?: string | null;
	/** Why its filters, or some of them, were left out; never written. */
	filtersProblem?: string | null;
	/** Why the node a link names was left out; never written. */
	entityProblem?: string | null;
	/** Why the row a link names was left out; never written. */
	rowProblem?: string;
	/** Why a publish of labels a link names was left out; never written. */
	labelsProblem?: string | null;
}

/** The parameters this module owns; every other one is left as it is. */
const OWNED = [
	'q',
	'mode',
	'topic',
	'row',
	'doc',
	't',
	'entity',
	'thumbs',
	'at',
	LABELS_PARAM,
	'panel',
	'max',
	'node',
	'nodeof',
	FILTER_PARAM,
	'only',
	...SETUP_PARAMS,
] as const;

/** The longest id of a node the graph's doors take. */
const MAX_ENTITY = 1024;
/** `value` where it could be a graph node's id, else none. An id is a node type and a key of it (`Person:7`), or a key
 *  alone, as links written before a graph had node types carry it: which node it names, or why none, is the viewer's to
 *  answer. */
export const readEntity = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' && value.length <= MAX_ENTITY ? value : null;
/** Why a link's or a view's `value` is no graph node's id, null where it names none or one. */
export const entityProblem = (value: unknown): string | null =>
	value === null || value === undefined || value === '' || readEntity(value) !== null
		? null
		: `its id is ${typeof value === 'string' ? `longer than ${MAX_ENTITY} characters` : 'not one this workbench can read'}`;

const text = (value: string | null): string | null => (value ? value : null);

export function readDockLink(params: Pick<URLSearchParams, 'get' | 'getAll' | 'has'>): DockLink {
	const t = Number(params.get('t'));
	const row = params.getAll('row');
	const panels = params.getAll('panel').filter((id): id is PanelId => isPanelId(id));
	const max = params.get('max');
	const { setups, problem } = readSetups(params);
	const where = readFilters(params);
	const node = params.get('node');
	const nodeOf = params.get('nodeof');
	const labels = readPublishIds(params.getAll(LABELS_PARAM));
	return {
		q: text(params.get('q')),
		mode: text(params.get('mode')),
		row: row.length > 0 ? row : null,
		doc: text(params.get('doc')),
		t: params.has('t') && Number.isFinite(t) ? Math.max(0, t) : null,
		entity: readEntity(params.get('entity')),
		thumbs: params.get('thumbs') === '1',
		placement: readPlacement(params.get('at')),
		labels: labels.ids,
		labelsProblem: labels.problem,
		panels: [...new Set(panels)],
		max: max !== null && isPanelId(max) ? max : null,
		setups,
		node:
			node !== null && node.length <= MAX_NODE && (nodeOf === 'graph' || nodeOf === 'tree')
				? { of: nodeOf, id: node }
				: null,
		filters: where.filters,
		only: params.get('only') === '1',
		entityProblem: entityProblem(params.get('entity')),
		setupProblem: problem,
		filtersProblem:
			[
				params.get('topic')
					? 'a topic is a filter like any other now, and is chosen in the Tree or on the map'
					: null,
				where.problem,
			]
				.filter((p) => p !== null)
				.join('; and ') || null,
	};
}

/** What of `link` was not used and why, as the page says it; null where all of it was. */
export function unusedOf(link: DockLink): string | null {
	const said = [
		link.rowProblem ? `This link’s item was not opened: ${link.rowProblem}.` : null,
		link.setupProblem ? `This link’s set-up was not used: ${link.setupProblem}.` : null,
		link.filtersProblem ? `This link’s filters were not all used: ${link.filtersProblem}.` : null,
		link.entityProblem
			? `This link’s node of the graph was not selected: ${link.entityProblem}.`
			: null,
		link.labelsProblem ? `This link’s labels were not shown: ${link.labelsProblem}.` : null,
	].filter((why) => why !== null);
	return said.length > 0 ? said.join(' ') : null;
}

/** `params` with this module's parameters replaced by `link`'s; the page's own are kept, in their order. */
export function writeDockLink(params: URLSearchParams, link: DockLink): URLSearchParams {
	const out = new URLSearchParams(params);
	for (const name of OWNED) out.delete(name);
	const set = (name: string, value: string | null): void => {
		if (value !== null && value !== '') out.set(name, value);
	};
	set('q', link.q);
	set('mode', link.mode);
	for (const key of link.row ?? []) out.append('row', key);
	set('doc', link.row === null ? link.doc : null);
	set('t', link.t === null ? null : String(Math.round(link.t * 100) / 100));
	set('entity', link.entity);
	set('thumbs', link.thumbs ? '1' : null);
	set('at', link.thumbs && link.placement === 'points' ? 'points' : null);
	for (const id of link.labels) out.append(LABELS_PARAM, id);
	for (const panel of link.panels) out.append('panel', panel);
	set('max', link.max);
	writeSetups(out, link.setups);
	if (link.node !== null) {
		out.set('node', link.node.id);
		out.set('nodeof', link.node.of);
	}
	writeFilters(out, link.filters);
	set('only', link.only ? '1' : null);
	return out;
}
