import { describe, expect, it, test } from 'vitest';
import { keepInFrame, leastSide, resizeByHandle } from './geometry.ts';

const frame = { width: 768, height: 576 };

describe('keepInFrame', () => {
	it('cuts a drawn or resized box at the picture’s edges', () => {
		expect(keepInFrame({ x: 749, y: -10, w: 107, h: 50 }, frame, 'cut')).toEqual({
			x: 749,
			y: 0,
			w: 19,
			h: 40,
		});
	});

	it('slides a moved box back in, keeping its size', () => {
		expect(keepInFrame({ x: 749, y: 560, w: 107, h: 50 }, frame, 'shift')).toEqual({
			x: 661,
			y: 526,
			w: 107,
			h: 50,
		});
	});

	it('shrinks a moved box only where it is larger than the picture', () => {
		expect(keepInFrame({ x: -5, y: 3, w: 900, h: 10 }, frame, 'shift')).toEqual({
			x: 0,
			y: 3,
			w: 768,
			h: 10,
		});
	});

	it('keeps a box as it is while the picture has no size', () => {
		const box = { x: -5, y: 3, w: 900, h: 10 };
		expect(keepInFrame(box, { width: 0, height: 0 }, 'cut')).toEqual(box);
	});
});

test('a box dragged shut keeps its least size, on the side of the edge left in place that the pointer is on', () => {
	const from = { x: 100, y: 50, w: 40, h: 30 };
	const resized = (
		handle: Parameters<typeof resizeByHandle>[1],
		dx: number,
		dy: number,
		of = from,
	) => resizeByHandle(of, handle, { dx, dy }, { shift: false, least: 3, frame });
	expect(resized('se', -40, -28)).toEqual({ x: 100, y: 50, w: 3, h: 3 });
	expect(resized('nw', 40, 28)).toEqual({ x: 137, y: 77, w: 3, h: 3 });
	// Past the edge across, the box turns over: never further from the pointer than its least size.
	expect(resized('e', -41, 0)).toEqual({ x: 97, y: 50, w: 3, h: 30 });
	expect(resized('e', -60, 0)).toEqual({ x: 80, y: 50, w: 20, h: 30 });
	// No room to turn over at the picture's edge, and a box found thinner is made no wider.
	expect(resized('e', -41, 0, { ...from, x: 1 })).toEqual({ x: 1, y: 50, w: 3, h: 30 });
	expect(resized('e', 20, 0, { ...from, h: 2 })).toEqual({ x: 100, y: 50, w: 60, h: 2 });
});

test('the least a side may be is a length on the screen, and never under one of the picture’s pixels', () => {
	expect([0.05, 0.5, 1, 5.24].map(leastSide)).toEqual([60, 6, 3, 1]);
});
