/**
 * The line of a drawn relation, and what is packed of it. Which way its head points, at the value's end, is drawn by the
 * shader in screen pixels and read in the browser suite (`e2e/canvas.spec.ts`).
 */
import { describe, expect, it } from 'vitest';
import { linkPath, packLinks } from './link-path.ts';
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
