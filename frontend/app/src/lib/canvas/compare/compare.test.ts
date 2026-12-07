/**
 * Two versions of an item, paired: each kind of shape matched by its own overlap, a pair alike only when it overlaps
 * almost wholly and carries one class, and a shape with no partner standing alone.
 */
import { describe, expect, it } from 'vitest';
import { diffVersions, type CompareShape, type MaskBits } from './compare.ts';

const shape = (over: Partial<CompareShape> & { index: number }): CompareShape => ({
	id: `s${over.index}`,
	shape: 'bbox',
	label: 'stamp',
	box: null,
	outline: null,
	mask: null,
	time: null,
	span: null,
	...over,
});

const kinds = (
	mine: CompareShape[],
	theirs: CompareShape[],
	frame: { width: number; height: number } | null = null,
) =>
	diffVersions(mine, theirs, frame).map((e) => [
		e.kind,
		e.mine?.index ?? null,
		e.theirs?.index ?? null,
	]);

/** A polygon with its bounding box, as a row holds both. */
const polygon = (index: number, outline: number[]): CompareShape => {
	const xs = outline.filter((_, i) => i % 2 === 0);
	const ys = outline.filter((_, i) => i % 2 === 1);
	const x = Math.min(...xs);
	const y = Math.min(...ys);
	return shape({
		index,
		shape: 'polygon',
		outline,
		box: { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y },
	});
};

const keypoint = (index: number, x: number, y: number): CompareShape =>
	shape({ index, shape: 'keypoint', box: { x, y, w: 0, h: 0 } });

/** A decoded mask over `box`, one string a row of pixels, `#` where it covers. */
const mask = (index: number, x: number, pixels: string[], w = 40): CompareShape => {
	const bits: MaskBits = {
		cols: pixels[0]?.length ?? 0,
		rows: pixels.length,
		covered: Uint8Array.from([...pixels.join('')].map((c) => (c === '#' ? 1 : 0))),
	};
	return shape({ index, shape: 'mask', mask: bits, box: { x, y: 0, w, h: 40 } });
};

describe('two versions of a picture', () => {
	it('pair boxes by overlap: alike, moved, relabelled, and one each alone', () => {
		const mine = [
			shape({ index: 0, box: { x: 0, y: 0, w: 100, h: 100 } }),
			shape({ index: 1, box: { x: 200, y: 0, w: 100, h: 100 } }),
			shape({ index: 2, label: 'seal', box: { x: 400, y: 0, w: 100, h: 100 } }),
			shape({ index: 3, box: { x: 600, y: 600, w: 10, h: 10 } }),
		];
		const theirs = [
			shape({ index: 0, box: { x: 1, y: 1, w: 100, h: 100 } }),
			shape({ index: 1, box: { x: 230, y: 0, w: 100, h: 100 } }),
			shape({ index: 2, box: { x: 400, y: 0, w: 100, h: 100 } }),
			shape({ index: 3, box: { x: 900, y: 900, w: 10, h: 10 } }),
		];
		expect(kinds(mine, theirs)).toEqual([
			['same', 0, 0],
			['changed', 1, 1],
			['changed', 2, 2],
			['mine', 3, null],
			['theirs', null, 3],
		]);
	});
});

describe('other kinds of shape', () => {
	it('pair regions of time by their stretch, spans by their characters in the same text, choices by class', () => {
		const mine = [
			shape({ index: 0, shape: 'segment', time: { start: 0, end: 10 } }),
			shape({ index: 1, shape: 'text', span: { text: 'Gustav Vasa', start: 0, end: 6 } }),
			shape({ index: 2, shape: 'tag', label: 'letter' }),
		];
		const theirs = [
			shape({ index: 0, shape: 'segment', time: { start: 1, end: 10 } }),
			shape({ index: 1, shape: 'text', span: { text: 'another line', start: 0, end: 6 } }),
			shape({ index: 2, shape: 'tag', label: 'map' }),
		];
		expect(kinds(mine, theirs)).toEqual([
			['same', 0, 0],
			['mine', 1, null],
			['mine', 2, null],
			['theirs', null, 1],
			['theirs', null, 2],
		]);
	});
});

describe('shapes with an area of their own', () => {
	it('pair polygons by the area they share, not by their boxes', () => {
		const mine = [
			polygon(0, [0, 0, 100, 0, 100, 100, 0, 100]),
			polygon(1, [200, 0, 300, 100, 200, 100]),
			polygon(2, [400, 0, 500, 0, 500, 100, 400, 100]),
			polygon(3, [600, 0, 700, 0, 650, 100]),
		];
		const theirs = [
			polygon(0, [1, 0, 101, 0, 101, 100, 1, 100]),
			// The other half of the same square: one box, no shared area.
			polygon(1, [200, 0, 300, 0, 300, 100]),
			polygon(2, [430, 0, 530, 0, 530, 100, 430, 100]),
			// The same three-cornered shape upside down: its edges cross the other's, and a third of the area is shared.
			polygon(3, [600, 100, 700, 100, 650, 0]),
		];
		expect(kinds(mine, theirs)).toEqual([
			['same', 0, 0],
			['mine', 1, null],
			['changed', 2, 2],
			['mine', 3, null],
			['theirs', null, 1],
			['theirs', null, 3],
		]);
	});

	it('pair keypoints by how near they are, against the longer side of the picture', () => {
		// On a picture 1000 wide: alike within 2, one keypoint moved within 10, two keypoints past it.
		const mine = [
			keypoint(0, 100, 100),
			keypoint(1, 300, 300),
			keypoint(2, 500, 500),
			keypoint(3, 700, 700),
		];
		const theirs = [
			keypoint(0, 102, 100),
			keypoint(1, 303, 300),
			keypoint(2, 510, 500),
			keypoint(3, 711, 700),
		];
		expect(kinds(mine, theirs, { width: 1000, height: 800 })).toEqual([
			['same', 0, 0],
			['changed', 1, 1],
			['changed', 2, 2],
			['mine', 3, null],
			['theirs', null, 3],
		]);
		// With no picture to measure against, only keypoints at one place are one keypoint.
		expect(
			kinds([keypoint(0, 10, 10), keypoint(1, 50, 50)], [keypoint(0, 10, 10), keypoint(1, 51, 50)]),
		).toEqual([
			['same', 0, 0],
			['mine', 1, null],
			['theirs', null, 1],
		]);
	});

	it('pair masks by the pixels they share, not by their boxes', () => {
		const mine = [
			mask(0, 0, ['##..', '##..', '##..', '##..']),
			// The right half of a box 40 wide, and the same pixels as a mask of its own, half as wide and half as fine.
			mask(1, 100, ['..##', '..##', '..##', '..##']),
			mask(2, 200, ['####', '####', '####', '####']),
		];
		const theirs = [
			mask(0, 0, ['..##', '..##', '..##', '..##']),
			mask(1, 120, ['#', '#'], 20),
			mask(2, 200, ['###.', '###.', '###.', '###.']),
		];
		expect(kinds(mine, theirs)).toEqual([
			['mine', 0, null],
			['same', 1, 1],
			['changed', 2, 2],
			['theirs', null, 0],
		]);
	});
});
