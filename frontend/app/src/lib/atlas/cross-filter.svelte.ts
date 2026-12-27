/**
 * What the dataset's map and the rest of the page know of each other: the map's own state (`@workbench/atlas`'s
 * `AtlasState`: the selection, the points a filter lit (`./lit.svelte.ts`), an item's neighbours, the colouring), the projection shown and
 * how its points are drawn.
 *
 * One for the page, not one a map: the dock mounts a panel again when it is moved, maximized or popped out, and the
 * selection and the choices stand through that; the results, the neighbours' list and the address read and set them from
 * outside the map.
 */
import { AtlasState, type ThumbPlacement } from '@workbench/atlas';
import type { AtlasSpace } from '@workbench/explorer-api';
import type { DatasetView } from '@workbench/explorer-api/descriptor';

class CrossFilter {
	/** The dataset's map: its selection, its filter, its colouring. */
	readonly map = new AtlasState();
	/** Which projection the map is showing. */
	space = $state<AtlasSpace>('text');
	/** The dataset whose map draws its points as their pictures where they are large enough on screen (#45), or
	 *  null: off by default, for one dataset at a time, and part of that dataset's address and saved views. */
	picturesFor = $state<string | null>(null);
	/** Where the pictures are drawn: at their cells' centres (the default) or at their points; part of the address and
	 *  the saved views beside the switch. */
	picturePlacement = $state<ThumbPlacement>('grid');

	/** Whether `dataset`'s map draws pictures. */
	picturesOn(dataset: string): boolean {
		return this.picturesFor === dataset;
	}

	/** Turn `dataset`'s pictures on or off; another dataset's are off either way. */
	setPictures(dataset: string, on: boolean): void {
		this.picturesFor = on ? dataset : null;
	}

	/** The projection of `view`'s that is read: the one chosen where the dataset declares it, else its first. The choice may
	 *  be another dataset's, or the one the page starts with, and the viewer refuses a space the dataset does not declare. */
	spaceOf(view: Pick<DatasetView, 'atlasSpaces'>): AtlasSpace {
		const { atlasSpaces: spaces } = view;
		return spaces.some((s) => s.name === this.space) ? this.space : (spaces[0]?.name ?? this.space);
	}
}

/** The one the page shares, imported by the map's panel and whatever feeds it. */
export const crossFilter = new CrossFilter();
