/**
 * The order the atlas draws its points in, the pure part: those that stand back (of no group, or left out by a filter or
 * a selection) first and the rest over them, so a group is never buried under points that belong to none. One number a
 * point, its index and how it is drawn, which the GPU reads its place and its colour by (`atlas-points.vertex.wgsl`): a
 * point that is hidden, or has not arrived, is in none and costs no vertex.
 */

/** How a point is drawn: as itself, as one of no group, left out by a filter or a selection, or not at all. */
export const ST_NORMAL = 0;
export const ST_NOISE = 1;
export const ST_DIMMED = 2;
export const ST_HIDDEN = 3;

/** The bits of a point's index: its state stands above them. */
const INDEX_BITS = 30;

/** Whether a point is drawn under the rest. */
export const standsBack = (state: number): boolean => state === ST_NOISE || state === ST_DIMMED;

/** The points of `runs`, each `[from, to)`, in the order they are drawn, each its index with its state above it. */
export function drawOrder(
	states: Uint8Array,
	runs: readonly (readonly [number, number])[],
): Uint32Array {
	let [back, front] = [0, 0];
	for (const [from, to] of runs)
		for (let i = from; i < to; i++) {
			if (standsBack(states[i]!)) back++;
			else if (states[i] === ST_NORMAL) front++;
		}
	const order = new Uint32Array(back + front);
	let [under, over] = [0, back];
	for (const [from, to] of runs)
		for (let i = from; i < to; i++) {
			const state = states[i]!;
			if (state === ST_NORMAL) order[over++] = i;
			else if (standsBack(state)) order[under++] = (i | (state << INDEX_BITS)) >>> 0;
		}
	return order;
}

/** How many points of `order` a filter, a selection or a list of neighbours lit, those it left out being under them; null
 *  where it left out none. */
export function litIn(order: Uint32Array): number | null {
	if (order.length === 0 || order[0]! >>> INDEX_BITS !== ST_DIMMED) return null;
	let [under, over] = [0, order.length];
	while (under < over) {
		const middle = (under + over) >> 1;
		if (order[middle]! >>> INDEX_BITS === ST_NORMAL) over = middle;
		else under = middle + 1;
	}
	return order.length - under;
}
