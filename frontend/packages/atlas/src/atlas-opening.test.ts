import { describe, expect, it } from 'vitest';
import { openingBox } from './atlas-opening.ts';

/** `n` points spread over a disc of radius `r` about `(x, y)`, the same every time. */
const disc = (n: number, x: number, y: number, r: number): [number, number][] =>
	Array.from({ length: n }, (_, i) => {
		const [far, turn] = [r * Math.sqrt((i + 0.5) / n), i * 2.399963];
		return [x + far * Math.cos(turn), y + far * Math.sin(turn)];
	});

function opened(points: [number, number][], drawn: Uint8Array | null = null) {
	const [xs, ys] = [points.map(([x]) => x), points.map(([, y]) => y)];
	const whole = {
		minX: Math.min(...xs),
		minY: Math.min(...ys),
		maxX: Math.max(...xs),
		maxY: Math.max(...ys),
	};
	return { box: openingBox(xs, ys, whole, drawn), whole };
}

describe('what the camera opens on', () => {
	const cloud = disc(2000, 0, 0, 5);

	it('is the box of all but the strays, a lone one or a few in one place, where they make the map much wider', () => {
		const { box } = opened([...cloud, [60, 0], [0, -70], ...disc(12, 40, 40, 0.1)]);

		for (const side of [box.maxX, box.maxY, -box.minX, -box.minY]) {
			expect(side).toBeGreaterThan(4.8);
			expect(side).toBeLessThanOrEqual(5);
		}
	});

	it('is every point where the strays make little of it, and where there are few points', () => {
		const near = opened([...cloud, [6, 0]]);
		expect(near.box).toBe(near.whole);
		const few = opened([...disc(200, 0, 0, 5), [60, 0]]);
		expect(few.box).toBe(few.whole);
	});

	it('holds every real group, however far apart they lie', () => {
		const { box, whole } = opened([...cloud, ...disc(300, 100, 80, 3)]);

		expect(box).toBe(whole);
	});

	it('judges by the points that have arrived alone', () => {
		const points: [number, number][] = [...cloud, [60, 0], [Number.NaN, Number.NaN]];
		const drawn = new Uint8Array(points.length).fill(1);
		drawn[2000] = 0;
		const whole = { minX: -5, minY: -5, maxX: 5, maxY: 5 };

		expect(
			openingBox(
				points.map(([x]) => x),
				points.map(([, y]) => y),
				whole,
				drawn,
			),
		).toBe(whole);
	});
});
