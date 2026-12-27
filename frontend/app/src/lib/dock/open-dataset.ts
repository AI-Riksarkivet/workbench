/**
 * Make a dataset the one the explorer, the plain table and the dock's link read: done by the page on screen, never by
 * a load.
 *
 * SvelteKit runs a load early (a hover's preload), out of order (a dataset opened second can be loaded before the one
 * opened first, measured 2026-11-30 under load) and for navigations it never shows (one the reader overtook), and it
 * reuses a preload's result for the click that follows. A load that opened its dataset as a side effect could
 * therefore leave the dataset shown reading another one's explorer, or none. So the loads only read and return
 * (`routes/datasets/[id]/+layout.ts`, `+page.ts`), and what they returned is opened here when, and only when, it is
 * rendered: the layout's `DatasetScope` opens the dataset before its page mounts, and the page follows its link.
 */
import {
	setActiveTable,
	setActiveView,
	type DatasetView,
} from '@workbench/explorer-api/descriptor';
import { toast } from '@ui-kit/core/toast';
import type { DatasetFacts } from '#lib/api/datasets.api.ts';
import { reading, versionsOf } from '#lib/api/reading.ts';
import { graphExplorer } from '#lib/graph/graph-explorer.svelte.ts';
import { explore } from '#lib/explore/explore.svelte.ts';
import { plain } from '#lib/plain/plain.svelte.ts';
import { graphGate } from '#lib/explore/pane-capabilities.ts';
import { consoles } from '#lib/query/query.svelte.ts';
import { readDockLink, type DockLink } from './link.ts';
import { applyLink } from './follow-link.ts';

/** What the dataset's layout load read: its facts, and its descriptor's view when it has one. */
export interface OpenedDataset {
	id: string;
	facts: DatasetFacts | null;
	view: DatasetView | null;
	/** The searchable table the address names (`?table=`). */
	table: string | null;
}

/** Make `opened` the dataset the explorer reads, and the plain table's when it has no descriptor, at the versions its
 *  facts name (`#lib/api/reading.ts`). Answers the page's hold on those versions, which it hands back as it goes. */
export function openDataset(opened: OpenedDataset): number {
	const hold = reading.set(opened.id, versionsOf(opened.facts));
	const refreshed = reading.refreshed(opened.id);
	explore.open(opened.id);
	if (opened.facts !== null) consoles.open(opened.facts, opened.view);
	setActiveTable(opened.table);
	if (opened.view !== null) setActiveView(opened.view);
	else if (opened.facts !== null && !opened.facts.stamped) {
		const lost = plain.open(opened.facts, opened.table, { keep: refreshed });
		if (lost !== null) toast.info(lost);
	}
	if (refreshed && opened.view !== null) {
		// Read again at the newer versions (the status bar's Refresh): what the results list and the graph hold is asked
		// again, each kept as the reader left it. Every other panel reads as it mounts again (the dock is mounted
		// afresh), and a held media link is one of the older versions' (`#lib/api/media-links.svelte.ts`).
		void explore.refresh();
		graphExplorer.readAgain(opened.id);
	} else if (opened.view !== null) explore.resume();
	return hold;
}

/** What a plain table's link says, with what a table with no descriptor cannot use left out and said. Pure. */
export function plainLinkFor(params: Pick<URLSearchParams, 'get' | 'getAll' | 'has'>): DockLink {
	const link = readDockLink(params);
	// A node of the graph is one of a graph a description states, and an item's labels are found by the key one names.
	const read: DockLink = {
		...link,
		...(link.entity !== null && { entity: null, entityProblem: graphGate(null) }),
		...(link.labels.length > 0 && {
			labels: [],
			labelsProblem:
				'nothing describes this dataset, so its rows have no identity to find labels by',
		}),
	};
	// A table with no descriptor has no pictures on its map: a link asking for them says it was not used.
	return read.thumbs
		? {
				...read,
				thumbs: false,
				setupProblem: [
					read.setupProblem,
					'the atlas’s pictures are for a dataset whose descriptor declares frames or thumbnails, and this table has none',
				]
					.filter(Boolean)
					.join('; and '),
			}
		: read;
}

/** Follow `link` on the dataset `opened` is: the explorer, graph and atlas for one with a descriptor; the plain
 *  table's set-ups, node and search for one without. */
export function followDatasetLink(opened: OpenedDataset, link: DockLink): void {
	if (opened.view !== null) {
		applyLink(opened.view, link);
		return;
	}
	if (plain.facts?.id !== opened.id) return;
	plain.map.only = link.only;
	plain.leftOut = link.leftOut ?? [];
	// The link the page holds already (a page mounted again on newer versions follows its own address once more) moves
	// nothing: the rows' page, sort and open row the reader has are kept.
	const node = plain.linked;
	const held =
		JSON.stringify(link.setups) === JSON.stringify(plain.setups) &&
		JSON.stringify(link.node) === JSON.stringify(node) &&
		JSON.stringify(link.filters) === JSON.stringify(plain.rows.filters);
	if (
		!held &&
		(Object.keys(link.setups).length > 0 || link.node !== null || link.filters.length > 0)
	)
		plain.restore(link.setups, link.node, link.filters);
	if (link.q && link.q !== plain.rows.q) plain.search(link.q);
}
