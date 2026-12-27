/**
 * Uniform spatial grid over the scatter's x/y extent for O(1)-ish hover picking.
 * Linear-scanning ~145k points on every pointermove is the dominant lag, so
 * point indices are bucketed into a GRID×GRID lattice once and a hover only
 * scans the target cell + widening neighbour rings. Pure (no Svelte/DOM).
 */

const GRID = 256;

export type SpatialGrid = {
	cells: number[][]; // row-major GRID*GRID buckets of point indices
	cols: number;
	rows: number;
	minX: number;
	minY: number;
	invW: number; // 1 / cellWidth
	invH: number; // 1 / cellHeight
};

/** Bucket every point (parallel `xs`/`ys`) into the lattice over `bounds`, or over the points' own extent. */
export function buildGrid(
	xs: Float32Array,
	ys: Float32Array,
	bounds?: { minX: number; minY: number; maxX: number; maxY: number },
): SpatialGrid {
	let minX = bounds?.minX ?? Infinity;
	let minY = bounds?.minY ?? Infinity;
	let maxX = bounds?.maxX ?? -Infinity;
	let maxY = bounds?.maxY ?? -Infinity;
	if (!bounds) {
		for (let i = 0; i < xs.length; i++) {
			const xi = xs[i]!;
			const yi = ys[i]!;
			if (xi < minX) minX = xi;
			if (xi > maxX) maxX = xi;
			if (yi < minY) minY = yi;
			if (yi > maxY) maxY = yi;
		}
	}
	if (!Number.isFinite(minX)) {
		minX = 0;
		minY = 0;
		maxX = 1;
		maxY = 1;
	}
	const spanX = maxX - minX || 1;
	const spanY = maxY - minY || 1;
	const grid: SpatialGrid = {
		cells: Array.from({ length: GRID * GRID }, () => []),
		cols: GRID,
		rows: GRID,
		minX,
		minY,
		invW: GRID / spanX,
		invH: GRID / spanY,
	};
	addToGrid(grid, xs, ys, 0, xs.length);
	return grid;
}

/** Bucket the points `from` up to `to` into `grid` (a point past its extent into the edge cell). A point not yet
 *  arrived has no position, and nothing to pick. */
export function addToGrid(
	grid: SpatialGrid,
	xs: Float32Array,
	ys: Float32Array,
	from: number,
	to: number,
): void {
	for (let i = from; i < to; i++) {
		const xi = xs[i]!;
		const yi = ys[i]!;
		if (Number.isNaN(xi) || Number.isNaN(yi)) continue;
		const cx = Math.min(GRID - 1, Math.max(0, ((xi - grid.minX) * grid.invW) | 0));
		const cy = Math.min(GRID - 1, Math.max(0, ((yi - grid.minY) * grid.invH) | 0));
		grid.cells[cy * GRID + cx]!.push(i);
	}
}

/** What {@link nearestIndex} is told of the points besides their places. */
export interface PickedAmong {
	/** Whether a point is not drawn, and so never found. */
	skip?: (i: number) => boolean;
	/** Whether a point is drawn under the rest. */
	back?: (i: number) => boolean;
	/** How far off a point is still under the pointer, in data units. */
	reach?: number;
	/** How far off the nearest may be, in data units: a cell of the grid is many screens wide once the map is zoomed far
	 *  in, so the pointer's place alone would find a point nowhere near it. */
	within?: number;
}

/** Nearest point index to data `(qx, qy)`: scan the target cell + widening
 *  neighbour rings until a hit; `null` where the nearest is past `within`. Of the
 *  points under the pointer, one drawn over the others is found before them. */
export function nearestIndex(
	grid: SpatialGrid,
	xs: Float32Array,
	ys: Float32Array,
	qx: number,
	qy: number,
	{ skip = () => false, back = () => false, reach = 0, within = Infinity }: PickedAmong = {},
): number | null {
	const g = grid;
	const unit = 1 / Math.max(g.invW, g.invH); // ~one grid cell in data units
	const maxR = Math.min(unit * 12, within);
	const cx = Math.min(g.cols - 1, Math.max(0, ((qx - g.minX) * g.invW) | 0));
	const cy = Math.min(g.rows - 1, Math.max(0, ((qy - g.minY) * g.invH) | 0));
	let best = -1;
	let bestD = Infinity;
	// The nearest of those drawn on top, while it is under the pointer.
	let top = -1;
	let topD = reach * reach;
	for (let r = 0; r < g.cols; r++) {
		const x0 = Math.max(0, cx - r);
		const x1 = Math.min(g.cols - 1, cx + r);
		const y0 = Math.max(0, cy - r);
		const y1 = Math.min(g.rows - 1, cy + r);
		for (let gy = y0; gy <= y1; gy++) {
			for (let gx = x0; gx <= x1; gx++) {
				if (r > 0 && gx > x0 && gx < x1 && gy > y0 && gy < y1) continue; // interior already scanned
				const bucket = g.cells[gy * g.cols + gx]!;
				for (const i of bucket) {
					const dx = xs[i]! - qx;
					const dy = ys[i]! - qy;
					const d = dx * dx + dy * dy;
					if ((d >= bestD && d > topD) || skip(i)) continue;
					if (d < bestD) {
						bestD = d;
						best = i;
					}
					if (d <= topD && !back(i)) {
						topD = d;
						top = i;
					}
				}
			}
		}
		const ringEdge = r / Math.max(g.invW, g.invH);
		// Nothing past this ring is nearer than the nearest, nor on top and under the pointer.
		if (best >= 0 && ringEdge * ringEdge > Math.max(bestD, topD)) break;
		if (ringEdge > Math.max(maxR, reach)) break;
	}
	if (top >= 0) return top;
	if (best < 0 || Math.sqrt(bestD) > maxR) return null;
	return best;
}
