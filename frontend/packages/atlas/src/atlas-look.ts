/**
 * How the atlas draws its points at a zoom, the pure part: their size and opacity by how many share the view.
 * `gpu-scatter.svelte` writes what these answer into its uniforms.
 */

/** The largest and smallest a point is drawn, CSS px across. */
const LARGEST = 11;
const SMALLEST = 2.2;
/** The largest a point that was looked for is drawn over those that were not: it is found, and hides little. */
const LARGEST_LIT = 5;
/** A point's diameter as a share of the distance between points spread evenly over the canvas. */
const SHARE = 0.5;
/** How much more crowded a map's groups are than its points spread evenly would be: what the overlap is judged at. */
const CROWDED = 6;
/** The faintest a point is drawn, so a lone one is still found among a million. */
const FAINTEST = 0.32;
/** How strong a point that stands back is drawn beside the others where they are the smallest, and the size, CSS px,
 *  from which it is drawn as strong: each is then read by itself, and pressed. */
const QUIETEST = 0.35;
const QUIET_TO = 6;

/**
 * A point's diameter (CSS px) and opacity where `count` points are spread over `area` CSS px² at the fit and the
 * camera is `zoom` times closer. A closer camera shows fewer of them, so they grow; where they are drawn at the smallest
 * they overlap, and their opacity falls so that a crowd reads darker than a scattering. `back` is how strong one that
 * stands back (of no group, or left out by a filter or a selection) is drawn beside the rest.
 */
export function pointLook(
	count: number,
	area: number,
	zoom: number,
): { size: number; opacity: number; back: number } {
	const inView = Math.max(1, count / Math.max(1, zoom) ** 2);
	const apart = Math.sqrt(area / inView);
	const size = Math.min(LARGEST, Math.max(SMALLEST, SHARE * apart));
	// How many points lie over one another in a group: past one, each is drawn fainter.
	const over = (CROWDED * inView * size * size) / area;
	const near = Math.min(1, Math.max(0, (size - SMALLEST) / (QUIET_TO - SMALLEST)));
	return {
		size,
		opacity: Math.max(FAINTEST, 1 / Math.sqrt(Math.max(1, over))),
		back: QUIETEST + (1 - QUIETEST) * near,
	};
}

/** How a point that a filter, a selection or a list of neighbours lit is drawn over the rest, which are drawn as `rest`:
 *  as one of the `lit` that share the view and not of the crowd it stands in, so a hundred of a million are seen. */
export function litLook(
	lit: number,
	area: number,
	zoom: number,
	rest: { size: number; opacity: number },
): { size: number; opacity: number } {
	const { size, opacity } = pointLook(lit, area, zoom);
	return {
		size: Math.max(rest.size, Math.min(LARGEST_LIT, size)),
		opacity: Math.max(rest.opacity, opacity),
	};
}
