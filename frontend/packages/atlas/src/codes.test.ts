import { expect, test } from 'vitest';
import { packed, paint, tally, tallyPairs } from './codes.ts';

// The same answers whether the codes are counted in an array or, spread too wide for one, in a map.
test.each([
	['close together', 7],
	['far apart', 7_000_000],
])('codes %s are counted and coloured, noise among them', (_, far) => {
	const codes = [far, -1, 0, far, 0, far];
	expect(new Map([...tally(codes)].sort())).toEqual(
		new Map(
			[
				[far, 3],
				[-1, 1],
				[0, 2],
			].sort() as [number, number][],
		),
	);
	expect(tally(codes, Uint8Array.of(1, 1, 0, 0, 0, 0))).toEqual(
		new Map([
			[far, 1],
			[-1, 1],
		]),
	);
	// A place held for a point that has not been read counts for none.
	const loaded = Uint8Array.from([1, 0, 1, 1, 0, 0]);
	expect(tally(codes, null, loaded)).toEqual(
		new Map([
			[0, 1],
			[far, 2],
		]),
	);
	expect(tally(codes, Uint8Array.of(1, 1, 0, 0, 0, 0), loaded)).toEqual(new Map([[far, 1]]));
	expect([...paint(codes, (code) => code + 1)]).toEqual([far + 1, 0, 1, far + 1, 1, far + 1]);
	expect(tallyPairs(codes, [1, 1, 0, 1, 0, 0], 2)).toEqual(
		new Map([
			[0, 2],
			[far * 2, 1],
			[far * 2 + 1, 2],
		]),
	);
});

test('no codes count nothing, and a colour is its bytes in the order the GPU reads them', () => {
	expect(tally([])).toEqual(new Map());
	expect([...new Uint8Array(Uint32Array.of(packed({ r: 1, g: 2, b: 3 })).buffer)]).toEqual([
		1, 2, 3, 255,
	]);
});
