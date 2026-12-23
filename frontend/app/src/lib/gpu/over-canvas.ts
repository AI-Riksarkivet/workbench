/**
 * What the page lays over a map's canvas (a legend, the zoom controls, a note): the map writes no name and lays no picture
 * behind it. The element holding the canvas and all that lies over it carries `data-map`, and each thing over it
 * `data-over-canvas`.
 */
export interface Box {
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
}

/** Where everything shown over `canvas` is, CSS px from its top left. */
export function boxesOver(canvas: Element | null): Box[] {
	const origin = canvas?.getBoundingClientRect();
	const over = canvas?.closest('[data-map]')?.querySelectorAll('[data-over-canvas]');
	if (!origin || !over) return [];
	return Array.from(over, (el) => el.getBoundingClientRect())
		.filter(({ width, height }) => width > 0 && height > 0)
		.map(({ left, top, width, height }) => ({
			left: left - origin.left,
			top: top - origin.top,
			width,
			height,
		}));
}
