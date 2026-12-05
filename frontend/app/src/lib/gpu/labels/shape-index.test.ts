import { describe, expect, it } from 'vitest';
import {
	pickAt,
	ShapeIndex,
	type PickKind,
	type PickShape,
	type PickSource,
} from './shape-index.ts';

interface Row {
	kind: PickKind;
	x: number;
	y: number;
	w: number;
	h: number;
	points?: number[];
	hidden?: boolean;
}

/** A layer of rows, picked through an index over their boxes, as the canvas asks it. */
function layer(rows: Row[]): PickSource {
	const index = new ShapeIndex(
		rows.map((row) => row.x),
		rows.map((row) => row.y),
		rows.map((row) => row.w),
		rows.map((row) => row.h),
		rows.length,
	);
	return {
		near: (minX, minY, maxX, maxY) => index.search(minX, minY, maxX, maxY),
		shape: (i: number, out: PickShape) => {
			const row = rows[i]!;
			if (row.hidden) return false;
			Object.assign(out, {
				...row,
				points: row.points ?? [],
				start: 0,
				end: row.points?.length ?? 0,
			});
			return true;
		},
	};
}

const TOLERANCE = 5;

describe('a pick through the index', () => {
	it('finds the shapes containing the point smallest first, then those within the tolerance nearest first', () => {
		const rows: Row[] = [
			{ kind: 'box', x: 0, y: 0, w: 100, h: 100 },
			{ kind: 'box', x: 10, y: 10, w: 20, h: 20 },
			// A triangle whose box holds the point and whose outline does not: a near miss, 1.4 off its edge.
			{ kind: 'polygon', x: 22, y: 10, w: 18, h: 18, points: [22, 10, 40, 10, 40, 28] },
			// Within the tolerance, 4 off the point.
			{ kind: 'box', x: 29, y: 15, w: 3, h: 3 },
			// Past the tolerance.
			{ kind: 'box', x: 40, y: 15, w: 3, h: 3 },
			// Containing, but hidden.
			{ kind: 'box', x: 20, y: 10, w: 10, h: 10, hidden: true },
		];
		expect(pickAt(25, 15, TOLERANCE, layer(rows))).toEqual([1, 0, 2, 3]);
	});

	it('finds a line and a keypoint by their distance alone, after the box the keypoint lies in', () => {
		const rows: Row[] = [
			{ kind: 'line', x: 0, y: 0, w: 50, h: 50, points: [0, 0, 50, 50] },
			{ kind: 'box', x: 60, y: 60, w: 30, h: 30 },
			{ kind: 'point', x: 70, y: 70, w: 0, h: 0 },
		];
		const source = layer(rows);
		// Inside the line's box and far from its path: nothing.
		expect(pickAt(40, 5, TOLERANCE, source)).toEqual([]);
		// 3 off its path.
		expect(pickAt(27, 23, TOLERANCE, source)).toEqual([0]);
		expect(pickAt(73, 70, TOLERANCE, source)).toEqual([1, 2]);
	});

	it('leaves a row whose box is not finite out of the index', () => {
		const index = new ShapeIndex([0, Number.NaN], [0, 0], [10, 10], [10, 10], 2);
		expect(index.search(-1, -1, 20, 20)).toEqual([0]);
		expect(new ShapeIndex([], [], [], [], 0).search(0, 0, 1, 1)).toEqual([]);
	});
});
