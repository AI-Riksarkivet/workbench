import { ArrowStore } from '@workbench/explorer-api/store';
import { readLabelColumns } from '../src/lib/gpu/labels/columns.ts';
import {
	PICK_TOLERANCE_PX,
	pickAt,
	ShapeIndex,
	type PickShape,
	type PickSource,
} from '../src/lib/gpu/labels/shape-index.ts';

// The pick benchmark the `pick benchmark p5000` case runs in the browser (`gestures.ts`): the canvas's own column reader
// and index over an item's label table, asked for picks back to back with nothing between them. Bundled by that case
// and loaded into a blank page, it sets `globalThis.pickBenchmark`.

interface Bench {
	numRows: number;
	columnsMs: number;
	indexMs: number;
	tolerance: number;
	/** Each round's milliseconds for `picks` picks, the first the page's first. */
	rounds: number[];
	/** The rows the picks found in all, so the work is not optimised away. */
	found: number;
}

function pickBenchmark(bytes: Uint8Array, picks: number, rounds: number, scale: number): Bench {
	const { table } = new ArrowStore().admit('labels', 'bench', null, bytes).rows;
	let began = performance.now();
	const c = readLabelColumns(table);
	const columnsMs = performance.now() - began;
	began = performance.now();
	const index = new ShapeIndex(c.x, c.y, c.width, c.height, c.numRows);
	const indexMs = performance.now() - began;
	const names = c.shapeType.names;
	// Each row as the canvas tests it (`AnnotationLayer.pickShape`), with no overlay: every shape's drawing reaching half
	// its 1.5-pixel stroke past it on screen (0.75 / scale image units), a keypoint's its 4-pixel marker too; a line by
	// its path, a polygon by its outline, anything else by its box.
	const STROKE_HALF = 0.75;
	const source: PickSource = {
		reach: (STROKE_HALF + 4) / scale,
		near: (minX, minY, maxX, maxY) => index.search(minX, minY, maxX, maxY),
		shape: (i: number, out: PickShape) => {
			out.x = c.x[i]!;
			out.y = c.y[i]!;
			out.w = c.width[i]!;
			out.h = c.height[i]!;
			out.points = c.polygon.values;
			out.start = c.polygon.offsets[i]!;
			out.end = c.polygon.offsets[i + 1]!;
			const name = names[c.shapeType.codes[i]!];
			const length = out.end - out.start;
			out.reach = STROKE_HALF / scale;
			if (name === 'keypoint' || name === 'point') {
				out.kind = 'point';
				out.reach += 4 / scale;
			} else if ((name === 'polyline' || name === 'line' || name === 'baseline') && length >= 4) {
				out.kind = 'line';
			} else out.kind = length >= 6 ? 'polygon' : 'box';
			return true;
		},
	};
	// The picks cross the shapes' extent in a grid.
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (let i = 0; i < c.numRows; i += 1) {
		minX = Math.min(minX, c.x[i]!);
		minY = Math.min(minY, c.y[i]!);
		maxX = Math.max(maxX, c.x[i]! + c.width[i]!);
		maxY = Math.max(maxY, c.y[i]! + c.height[i]!);
	}
	const side = Math.ceil(Math.sqrt(picks));
	const tolerance = PICK_TOLERANCE_PX / scale;
	const times: number[] = [];
	let found = 0;
	for (let round = 0; round < rounds; round += 1) {
		const t = performance.now();
		for (let k = 0; k < picks; k += 1) {
			const x = minX + ((maxX - minX) * ((k % side) + 0.5)) / side;
			const y = minY + ((maxY - minY) * (Math.floor(k / side) + 0.5)) / side;
			found += pickAt(x, y, tolerance, source).length;
		}
		times.push(performance.now() - t);
	}
	return { numRows: c.numRows, columnsMs, indexMs, tolerance, rounds: times, found };
}

(globalThis as { pickBenchmark?: typeof pickBenchmark }).pickBenchmark = pickBenchmark;
