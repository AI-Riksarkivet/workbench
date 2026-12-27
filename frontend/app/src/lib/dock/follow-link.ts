/**
 * A dataset's dock opened on what its link says (`#lib/dock/link.ts`): the search and the filters, the row opened and
 * the graph's entity, whose rows are listed where the link names no words, narrowed by its filters. The panels the
 * link names are the page's to bring in front, over the layout it restores: the link is answered for that.
 *
 * Two halves, so a load stays pure: `linkFor` reads the link and says what of it this dataset cannot use, touching no
 * state, and `applyLink` makes the explorer, the graph and the atlas follow it, which only the page on screen does
 * (`#lib/dock/open-dataset.ts`).
 */
import type { SearchMode } from '@workbench/explorer-api';
import type { RowFilter } from '@workbench/explorer-api/row-filters';
import { explore } from '#lib/explore/explore.svelte.ts';
import { thumbSource, type ThumbView } from '#lib/atlas/pictures.ts';
import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
import { graphExplorer } from '#lib/graph/graph-explorer.svelte.ts';
import { labels } from '#lib/explore/labels.svelte.ts';
import { fitFilters } from '#lib/explore/filters/filters.ts';
import { itemColumns, itemsTable } from '#lib/explore/filters/item-columns.ts';
import { graphGate } from '#lib/explore/pane-capabilities.ts';
import { readDockLink, type DockLink } from './link.ts';
import { counted } from './panel-footer.ts';

type LinkedView = ThumbView &
	Parameters<typeof graphGate>[0] & {
		id: string;
		readonly keyFields: readonly string[];
		hasMode(mode: SearchMode): boolean;
	} & Parameters<typeof itemColumns>[0];

/** What a stamped dataset's link says, with what of it the dataset cannot use left out and said. Pure. */
export function linkFor(
	view: LinkedView,
	params: Pick<URLSearchParams, 'get' | 'getAll' | 'has'>,
): DockLink {
	const read = readDockLink(params);
	const fields = view.keyFields.length;
	const misnamed = read.row !== null && read.row.length !== fields;
	// A node of the graph is one of the graph the description states: none is, where it states none or it is not built.
	const graph = read.entity === null ? null : graphGate(view);
	const table = itemsTable(view, params.get('table'));
	const { filters, leftOut } = fitFilters(
		read.filters,
		table === null ? [] : itemColumns(view, table),
	);
	const link: DockLink = {
		...read,
		filters,
		leftOut: [...(read.leftOut ?? []), ...leftOut],
		...(misnamed && {
			row: null,
			rowProblem: `it names it by ${counted(read.row?.length ?? 0, 'value')}, where an item of this dataset is named by ${fields}`,
		}),
		...(graph !== null && { entity: null, entityProblem: graph }),
	};
	// Pictures on the map are for a dataset that declares them; a link asking for them elsewhere says it was not used.
	const pictures = thumbSource(view);
	const picturesProblem =
		link.thumbs && pictures.role === null
			? `the atlas’s pictures are for a dataset that declares frames or thumbnails: ${pictures.reason.replace(/\.$/, '')}`
			: null;
	// A stamped dataset draws its Atlas, Graph and Tree from its descriptor: a set-up the link carries is for a table with
	// none, so it is not used, and the page says so rather than dropping it unseen.
	const carried = Object.keys(link.setups).length > 0 || link.node !== null || link.setupProblem;
	const problems = [
		carried
			? 'set-ups of the Atlas, Graph and Tree apply to a table with no workbench descriptor, and this dataset has one, which draws them'
			: null,
		picturesProblem,
	].filter((p): p is string => p !== null);
	return carried || picturesProblem
		? {
				...link,
				setups: carried ? {} : link.setups,
				node: carried ? null : link.node,
				thumbs: link.thumbs && pictures.role !== null,
				setupProblem: problems.join('; and '),
			}
		: link;
}

/** Make the explorer, the graph and the atlas follow `link` (as `linkFor` read it), on the dataset `view` shows. */
export function applyLink(view: LinkedView, link: DockLink): void {
	const entity = graphExplorer.open(view.id, link.entity) ? link.entity : null;
	crossFilter.setPictures(view.id, link.thumbs);
	crossFilter.picturePlacement = link.placement;
	labels.show(view.id, link.labels);
	crossFilter.map.only = link.only;
	explore.leftOut = link.leftOut ?? [];
	const mode =
		link.mode !== null && view.hasMode(link.mode as SearchMode) ? (link.mode as SearchMode) : null;
	const asks = link.q !== null || link.filters.length > 0;
	const { named } = explore;
	const filters = (of: readonly RowFilter[]): string => JSON.stringify(of);
	// The search the page holds already (a page mounted again on newer versions follows its own address once more) is not
	// asked again, and a selection listed over it stays.
	const held =
		(link.q ?? '') === named.q &&
		(mode === null || mode === explore.spec.mode) &&
		filters(link.filters) === filters(named.filters);
	if (entity !== null && link.q === null) {
		explore.narrowBy(link.filters);
		graphExplorer.listEntity(entity);
	} else if (!held && (asks || (named.filters.length > 0 && explore.mapSelection === null))) {
		explore.apply({
			...explore.spec,
			q: link.q ?? '',
			filters: link.filters.length > 0 ? link.filters : undefined,
			...(mode ? { mode } : {}),
		});
	}
	if (link.row !== null) explore.openLinked(link.row, link.t);
	else if (link.doc !== null)
		explore.active = explore.playerRow(link.doc, link.t ?? 0, link.t ?? 0);
}

/** Read `params` as a link to the dataset `view` shows, and follow it. */
export function followLink(
	view: LinkedView,
	params: Pick<URLSearchParams, 'get' | 'getAll' | 'has'>,
): DockLink {
	const link = linkFor(view, params);
	applyLink(view, link);
	return link;
}
