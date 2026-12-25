/**
 * What the atlas's panel draws its toolbar and footer from (`AtlasTools.svelte`, `PanelFrame.svelte`): a value the map
 * hands up whenever it changes (`AtlasMap.svelte`'s `onstate`), never anything the map draws, so a tool is never drawn
 * from a map that is gone.
 */
import type { AtlasSpace } from '@workbench/explorer-api';
import type { SelectOption } from '@ui-kit/core/select';
import type { FooterFields } from '#lib/dock/panel-footer.ts';
import type { ThumbSource } from './atlas-thumbs.ts';
import type { ColorBy } from './cross-filter.svelte.ts';

/** How wide a map must be to hold its legend beside its points; a narrower one draws it behind the toolbar's Legend. */
export const LEGEND_BESIDE_PX = 672;

/** What a drag on the map does. */
export type AtlasTool = 'lasso' | 'pan';

export interface AtlasMapState {
	/** The map has points to show: its tools are offered. */
	drawing: boolean;
	/** The dataset's projections, each offered once built. */
	spaceTabs: readonly { value: AtlasSpace; label: string; disabled: boolean; title: string }[];
	/** What the points can be coloured by, and what they are: nothing is offered where nothing tells them apart. */
	colorOptions: readonly SelectOption[];
	colouredBy: ColorBy;
	/** What the points are drawn as when pictures are on, or why they cannot be. */
	pictures: ThumbSource;
	picturesOn: boolean;
	/** Why the density under the points cannot be drawn; null where it can. */
	density: string | null;
	/** How many points are selected, and whether their rows are being read, are, or could not be. */
	selectionCount: number;
	selectionRows: 'reading' | 'read' | 'failed';
	/** The map is wide enough to hold its legend beside its points (`LEGEND_BESIDE_PX`): no Legend toggle is offered. */
	legendBeside: boolean;
	/** What the footer says of the map; null while it draws nothing. */
	footer: FooterFields | null;
}
