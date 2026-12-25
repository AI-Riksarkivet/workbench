/**
 * A dataset's dock opened on what its link says (`#lib/dock/link.ts`): the search and the topic, the row opened and
 * the graph's entity, whose rows are listed where the link names no search. The panels the link names are the page's to bring in front, over the layout it restores: the
 * link is answered for that.
 *
 * Two halves, so a load stays pure: `linkFor` reads the link and says what of it this dataset cannot use, touching no
 * state, and `applyLink` makes the explorer, the graph and the atlas follow it, which only the page on screen does
 * (`#lib/dock/open-dataset.ts`).
 */
import type { SearchMode } from '@workbench/explorer-api';
import { explore } from '#lib/explore/explore.svelte.ts';
import { thumbSource, type ThumbView } from '#lib/atlas/atlas-thumbs.ts';
import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
import { graphExplorer } from '#lib/graph/graph-explorer.svelte.ts';
import { labels } from '#lib/explore/labels.svelte.ts';
import { graphGate } from '#lib/explore/pane-capabilities.ts';
import { readDockLink, type DockLink } from './link.ts';
import { counted } from './panel-footer.ts';

type LinkedView = ThumbView &
	Parameters<typeof graphGate>[0] & {
		id: string;
		readonly keyFields: readonly string[];
		hasMode(mode: SearchMode): boolean;
	};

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
	const link: DockLink = {
		...read,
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
	// A stamped dataset draws its Atlas, Graph and Tree from its descriptor, and filters its results by its own fields: a
	// set-up or a column's filter the link carries is for a table with none, so it is not used, and the page says so rather than dropping it unseen.
	const carried =
		Object.keys(link.setups).length > 0 ||
		link.node !== null ||
		link.filters.length > 0 ||
		link.setupProblem;
	const problems = [
		carried
			? 'set-ups of the Atlas, Graph and Tree, and filters of the rows by a column, apply to a table with no workbench descriptor, and this dataset has one, which draws them'
			: null,
		picturesProblem,
	].filter((p): p is string => p !== null);
	return carried || picturesProblem
		? {
				...link,
				setups: carried ? {} : link.setups,
				node: carried ? null : link.node,
				filters: carried ? [] : link.filters,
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
	if (link.q || link.topic) {
		const mode =
			link.mode !== null && view.hasMode(link.mode as SearchMode) ? link.mode : undefined;
		explore.apply({
			...explore.spec,
			q: link.q ?? '',
			topic: link.topic ?? undefined,
			...(mode ? { mode: mode as SearchMode } : {}),
		});
	} else if (entity !== null) graphExplorer.listEntity(entity);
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
