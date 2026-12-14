/**
 * The line of a drawn relation, and what is packed of it. Which way its head points, at the value's end, is drawn by the
 * shader in screen pixels and read in the browser suite (`e2e/canvas.spec.ts`).
 */
import { describe, expect, it } from 'vitest';
import { linkPath, movedLinks, packLinks } from './link-path.ts';
import { PRIM_LINK, PRIM_WORDS } from './scene.ts';

const at = (x: number, y: number, w = 10, h = 10) => ({ x, y, w, h });

describe('a link', () => {
	it('runs from the centre of the key’s box to the centre of the value’s', () => {
		expect(linkPath(at(0, 10, 20, 20), at(290, 390, 20, 20))).toEqual([10, 20, 300, 400]);
	});

	it('is not drawn between two centres less than an image unit apart', () => {
		expect(linkPath(at(50, 50), at(50, 50))).toBeNull();
		expect(linkPath(at(50, 50), at(50.2, 50.2))).toBeNull();
	});

	it('is packed as one record of its line, and not when either end is not drawn', () => {
		const shown = [at(0, 0), at(100, 0), null];
		const packed = packLinks(
			[
				{ from: 0, to: 1 },
				{ from: 1, to: 2 },
				{ from: 2, to: 0 },
			],
			(row) => shown[row] ?? null,
		);
		expect(packed.count).toBe(1);
		expect([...packed.floats.subarray(0, 4)]).toEqual([5, 5, 105, 5]);
		expect(packed.words[6]! & 0xff).toBe(PRIM_LINK);
		expect(packed.words).toHaveLength(PRIM_WORDS);
	});
});

describe('the links of a dragged shape', () => {
	const links = [
		{ from: 0, to: 1 },
		{ from: 2, to: 3 },
		{ from: 1, to: 3 },
	];
	const placed = [at(0, 0), at(100, 0), at(0, 100), at(100, 100)];
	const packed = packLinks(links, (row) => placed[row] ?? null);

	it('are drawn anew where it is, every other record as it was', () => {
		const moved = [at(0, 0), at(100, 40), at(0, 100), at(100, 100)];
		const next = movedLinks(packed, links, [0, 2], (row) => moved[row] ?? null);
		expect(next).not.toBeNull();
		const lines = [0, 1, 2].map((k) => [
			...next!.floats.subarray(k * PRIM_WORDS, k * PRIM_WORDS + 4),
		]);
		expect(lines).toEqual([
			[5, 5, 105, 45],
			[5, 105, 105, 105],
			[105, 45, 105, 105],
		]);
		expect([...packed.floats.subarray(0, 4)]).toEqual([5, 5, 105, 5]);
	});

	it('are left to a whole packing when one of them joins or leaves the drawn ones', () => {
		const onto = [at(0, 0), at(0, 0), at(0, 100), at(100, 100)];
		expect(movedLinks(packed, links, [0, 2], (row) => onto[row] ?? null)).toBeNull();
		const hidden = packLinks(links, (row) => (row === 1 ? null : (placed[row] ?? null)));
		expect(movedLinks(hidden, links, [0], (row) => placed[row] ?? null)).toBeNull();
	});
});
