/** Where a label's box is drawn, and how near it a press takes it. Pure. */

/** How far from a handle, a corner or an edge a press still takes it, in CSS pixels. */
export const HIT_THRESHOLD_PX = 8;

/** A box's corners where it is drawn, `[x0, y0, x1, y1, …]` clockwise from its top left: turned by `rotation` radians
 *  about its centre, as the shader turns it (`gpu/draw/shapes.vertex.wgsl`). */
export function boxCorners(
	{ x, y, w, h }: { x: number; y: number; w: number; h: number },
	rotation: number,
): number[] {
	const [cx, cy] = [x + w / 2, y + h / 2];
	const [cos, sin] = [Math.cos(rotation), Math.sin(rotation)];
	const sides = [
		[-1, -1],
		[1, -1],
		[1, 1],
		[-1, 1],
	] as const;
	return sides.flatMap(([across, down]) => {
		const [dx, dy] = [(across * w) / 2, (down * h) / 2];
		return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
	});
}
