/**
 * How the atlas draws its points at a zoom, the pure part: their size and opacity by how many share the view, and how
 * much of the density under them shows. `gpu-scatter.svelte` writes what these answer into its uniforms.
 */

/** The largest and smallest a point is drawn, CSS px across. */
const LARGEST = 11;
const SMALLEST = 1.8;
/** A point's diameter as a share of the distance between points spread evenly over the canvas. */
const SHARE = 0.5;
/** How much more crowded a map's groups are than its points spread evenly would be: what the overlap is judged at. */
const CROWDED = 6;
/** The faintest a point is drawn, so a lone one is still found among a million. */
const FAINTEST = 0.32;

/**
 * A point's diameter (CSS px) and opacity where `count` points are spread over `area` CSS px² at the fit and the
 * camera is `zoom` times closer. A closer camera shows fewer of them, so they grow; where they are drawn at the smallest
 * they overlap, and their opacity falls so that a crowd reads darker than a scattering.
 */
export function pointLook(
	count: number,
	area: number,
	zoom: number,
): { size: number; opacity: number } {
	const inView = Math.max(1, count / Math.max(1, zoom) ** 2);
	const apart = Math.sqrt(area / inView);
	const size = Math.min(LARGEST, Math.max(SMALLEST, SHARE * apart));
	// How many points lie over one another in a group: past one, each is drawn fainter.
	const over = (CROWDED * inView * size * size) / area;
	return { size, opacity: Math.max(FAINTEST, 1 / Math.sqrt(Math.max(1, over))) };
}

/** The fewest points a density is drawn under: fewer make blots and no shape. */
export const DENSITY_FROM = 400;
/** The zoom past which the density gives way to the points, and the one at which it is gone. */
const FADES_FROM = 3;
const GONE_AT = 12;

/** How much of the density under `count` points shows at `zoom` times the fit, 0 to 1. */
export function densityOpacity(count: number, zoom: number): number {
	if (count < DENSITY_FROM) return 0;
	const t = Math.log(zoom / FADES_FROM) / Math.log(GONE_AT / FADES_FROM);
	return 1 - Math.min(1, Math.max(0, t));
}
