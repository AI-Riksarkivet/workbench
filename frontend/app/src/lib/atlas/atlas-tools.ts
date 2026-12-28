/**
 * What the atlas's panel draws its toolbar and footer from (`AtlasTools.svelte`, `PanelFrame.svelte`): a value the map
 * hands up whenever it changes (`DatasetMap.svelte`'s `onstate`), never anything the map draws, so a tool is never drawn
 * from a map that is gone.
 */
import type { MapFacts } from '@workbench/atlas';
import type { AtlasSpace } from '@workbench/explorer-api';
import { counted } from '#lib/words.ts';
import { type FooterFields } from '#lib/dock/panel-footer.ts';
import type { ThumbSource } from './pictures.ts';

export interface AtlasMapState {
	/** The map has points to show: its tools are offered. */
	drawing: boolean;
	/** The dataset's projections, each offered once built. */
	spaceTabs: readonly { value: AtlasSpace; label: string; disabled: boolean; title: string }[];
	/** What the points can be coloured by, and what they are: nothing is offered where nothing tells them apart. */
	colorOptions: MapFacts['colours'];
	colouredBy: MapFacts['colouredBy'];
	/** What the points are drawn as when pictures are on, or why they cannot be. */
	pictures: ThumbSource;
	picturesOn: boolean;
	/** How many points are selected, and whether their rows are being read, are, or could not be. */
	selectionCount: number;
	selectionRows: 'reading' | 'read' | 'failed';
	/** The map's legend shows: by the reader's own choice, or else by its width. */
	legendShown: boolean;
	/** Whether a filter lights some of the points, or none, and leaves the rest out. */
	lit: boolean;
	/** What the footer says of the map; null while it draws nothing. */
	footer: FooterFields | null;
}

/** What a map's footer says of the points its camera opened without, for its notes; nothing where it opened on them all. */
export function outsideNote(facts: Pick<MapFacts, 'outside'> | null): string[] {
	const { points, about } = facts?.outside ?? { points: 0, about: false };
	if (points === 0) return [];
	const lie = `${counted(points, 'point')} ${points === 1 ? 'lies' : 'lie'}`;
	return [
		`${about ? 'About ' : ''}${lie} far from the rest, outside the opening view: zoom out to see ${points === 1 ? 'it' : 'them'}.`,
	];
}
