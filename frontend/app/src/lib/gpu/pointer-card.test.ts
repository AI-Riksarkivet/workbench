import { describe, expect, it } from 'vitest';
import { cardPlace } from './pointer-card.ts';

const canvas = { width: 640, height: 480 };
const card = { width: 256, height: 120 };

describe('the card beside the pointer', () => {
	it('stands to the right of the pointer, to its left where there is no room, and never off the canvas', () => {
		expect(cardPlace({ x: 100, y: 200 }, card, canvas, null)).toEqual({ x: 118, y: 140 });
		expect(cardPlace({ x: 500, y: 200 }, card, canvas, null)).toEqual({ x: 226, y: 140 });
		expect(cardPlace({ x: 100, y: 5 }, card, canvas, null)).toEqual({ x: 118, y: 8 });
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
