import { describe, expect, it } from 'vitest';
import { keepInFrame } from './geometry.ts';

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
