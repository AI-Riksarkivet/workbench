/**
 * The focus follows an act to the chip it makes, where the chip is another panel's or the act's own button goes with it:
 * "Use as filter" on the map, "Show on map" of a query. The panel asked for may be mounted only then, so what is asked
 * waits here until that panel's Filters is drawn (`./Filters.svelte`).
 */
export interface ChipAsked {
	/** The panel, by the id of its Filters. */
	panel: string;
	/** The last filter, or what narrows the panel beside the filters. */
	made: 'filter' | 'other';
	/** The button pressed. */
	from: HTMLElement;
}

class ChipFocus {
	asked = $state.raw<ChipAsked | null>(null);
}

export const chipFocus = new ChipFocus();

/** Whether the focus is still where the act left it: on its button, or on nothing once that is gone. */
export function isWaiting({ from }: ChipAsked): boolean {
	const { activeElement, body } = from.ownerDocument;
	return activeElement === null || activeElement === body || activeElement === from;
}
