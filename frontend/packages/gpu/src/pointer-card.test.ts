import { describe, expect, it } from 'vitest';
import { cardClear, cardPlace } from './pointer-card.ts';

const canvas = { width: 640, height: 480 };
const card = { width: 256, height: 120 };

describe('the card beside the pointer', () => {
	it('stands to the right of the pointer, to its left where there is no room, and never off the canvas', () => {
		expect(cardPlace({ x: 100, y: 200 }, card, canvas, null)).toEqual({ x: 118, y: 140 });
		expect(cardPlace({ x: 500, y: 200 }, card, canvas, null)).toEqual({ x: 226, y: 140 });
		expect(cardPlace({ x: 100, y: 5 }, card, canvas, null)).toEqual({ x: 118, y: 8 });
	});

	it('leaves the mark under the pointer to be seen: under it, over it where there is no room below, else beside it', () => {
		const at = { x: 300, y: 200 };
		const mark = { left: 250, top: 180, right: 350, bottom: 220 };
		expect(cardClear(at, card, canvas, mark)).toEqual({ x: 172, y: 228 });
		expect(cardClear(at, card, canvas, { ...mark, bottom: 400 })).toEqual({ x: 172, y: 52 });
		const tall = { ...mark, top: 20, bottom: 460 };
		expect(cardClear(at, card, canvas, tall)).toEqual({ x: 358, y: 140 });
		expect(cardClear(at, card, canvas, { ...tall, left: 290, right: 600 })).toEqual({
			x: 26,
			y: 140,
		});
		// A mark as large as the canvas: beside the pointer.
		const all = { left: 0, top: 0, right: 640, bottom: 480 };
		expect(cardClear(at, card, canvas, all)).toEqual(cardPlace(at, card, canvas, null));
	});

	it('lies wholly beside the line under the pointer, wherever on the canvas that is and however the line runs', () => {
		const covering: string[] = [];
		for (let degrees = 0; degrees < 180; degrees += 5) {
			const turn = (degrees * Math.PI) / 180;
			const along = [Math.cos(turn), Math.sin(turn)] as const;
			for (let x = 0; x <= canvas.width; x += 40) {
				for (let y = 0; y <= canvas.height; y += 40) {
					const { x: left, y: top } = cardPlace({ x, y }, card, canvas, along);
					expect(Math.min(left, top)).toBeGreaterThanOrEqual(8);
					expect(left + card.width).toBeLessThanOrEqual(canvas.width - 8);
					expect(top + card.height).toBeLessThanOrEqual(canvas.height - 8);
					// Every corner on one side of the line, and none nearer than the pointer stands from the card.
					const off = [left, left + card.width].flatMap((cx) =>
						[top, top + card.height].map((cy) => (cx - x) * along[1] - (cy - y) * along[0]),
					);
					if (!off.every((by) => by > 17.9) && !off.every((by) => by < -17.9))
						covering.push(`${degrees}° at ${x},${y}`);
				}
			}
		}
		expect(covering).toEqual([]);
	});
});
