/** How far out and in a picture may be zoomed: the least and the most CSS pixels one of its own takes. */
export const PICTURE_ZOOM = { least: 0.05, most: 50 } as const;

/** The zoom `factor` times `zoom`, held within `PICTURE_ZOOM`. One already past an end, as the fit of a picture very large
 *  or very small is, goes no further that way, and is not brought back by asking for more of it. */
export function zoomedBy(zoom: number, factor: number): number {
	const least = Math.min(PICTURE_ZOOM.least, zoom);
	const most = Math.max(PICTURE_ZOOM.most, zoom);
	return Math.max(least, Math.min(most, zoom * factor));
}

/** The end of a view's zoom it stands at: it goes no closer, or no wider. */
export type ZoomEnd = 'closest' | 'widest';

/** The end of its zoom a picture at `zoom` stands at, or null between them. */
export const pictureEnd = (zoom: number): ZoomEnd | null =>
	zoom <= PICTURE_ZOOM.least ? 'widest' : zoom >= PICTURE_ZOOM.most ? 'closest' : null;

/** A view's scale as its controls say it: in percent, one past 100 times in times, and one under half a percent as less. */
export function zoomLevel(scale: number): string {
	if (scale >= 100) return `${Math.round(scale).toLocaleString()}×`;
	return scale < 0.005 ? '<1%' : `${Math.round(scale * 100)}%`;
}

/**
 * What the zoom controls drive: a view that can be zoomed and fitted and, where it is of a still, shown at its own size.
 * Each canvas hands its own to the same controls.
 */
export interface Zoomable {
	/** Image pixels per CSS pixel: 1 is the picture at its own size. A map or a graph has no size of its own: 1 is its
	 *  fit. */
	readonly scale: number;
	/** The end of its zoom it stands at, past which it goes no further that way; null between them. */
	readonly end: ZoomEnd | null;
	zoomIn(): void;
	zoomOut(): void;
	/** Fit the whole of it to the view. */
	resetView(): void;
	/** Show the picture at its own size; absent where there is no such size. */
	actualSize?(): void;
}
