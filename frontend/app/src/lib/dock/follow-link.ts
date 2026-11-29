/**
 * Open a dataset's dock on what its link says (`#lib/dock/link.ts`), once the dataset is the active view: the
 * search and the topic, the row opened and the graph's entity. The panels the link names are the page's to bring in front, over
 * the layout it restores: the link is answered for that.
 */
import type { SearchMode } from '@workbench/explorer-api';
import { explore } from '#lib/explore/explore.svelte.ts';
import { thumbSource, type ThumbView } from '#lib/atlas/atlas-thumbs.ts';
import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
import { graphExplorer } from '#lib/graph/graph-explorer.svelte.ts';
import { readDockLink, type DockLink } from './link.ts';

export function followLink(
	view: ThumbView & { id: string; hasMode(mode: SearchMode): boolean },
	params: Pick<URLSearchParams, 'get' | 'getAll' | 'has'>,
): DockLink {
	const link = readDockLink(params);
	graphExplorer.open(view.id, link.entity);
	// Pictures on the map are for a dataset that declares them; a link asking for them elsewhere says it was not used.
	const pictures = thumbSource(view);
	crossFilter.setPictures(view.id, link.thumbs && pictures.role !== null);
	crossFilter.picturePlacement = link.placement;
	const picturesProblem =
		link.thumbs && pictures.role === null
			? `the atlas’s pictures are for a dataset that declares frames or thumbnails: ${pictures.reason.replace(/\.$/, '')}`
			: null;
	if (link.q || link.topic) {
		const mode =
			link.mode !== null && view.hasMode(link.mode as SearchMode) ? link.mode : undefined;
		explore.apply({
			...explore.spec,
			q: link.q ?? '',
			topic: link.topic ?? undefined,
			...(mode ? { mode: mode as SearchMode } : {}),
		});
	}
	if (link.row !== null) explore.openLinked(link.row, link.t);
	else if (link.doc !== null)
		explore.active = explore.playerRow(link.doc, link.t ?? 0, link.t ?? 0);
	// A stamped dataset draws its Atlas, Graph and Tree from its descriptor: a set-up the link carries
	// is for a table with none, so it is not used, and the page says so rather than dropping it unseen.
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
