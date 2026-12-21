import { describe, expect, it } from 'vitest';
import {
	forgetVisit,
	parseRecents,
	readRecents,
	rememberVisit,
	visited,
	writeRecents,
	type Recent,
} from './recents.ts';

const r = (id: string): Recent => ({ id, name: id.toUpperCase() });

/** A `Storage` held in a map, or one that refuses every access. */
function memory(): Storage {
	const held = new Map<string, string>();
	return {
		get length() {
			return held.size;
		},
		clear: () => held.clear(),
		getItem: (k) => held.get(k) ?? null,
		key: (i) => [...held.keys()][i] ?? null,
		removeItem: (k) => void held.delete(k),
		setItem: (k, v) => void held.set(k, v),
	};
}
const refusing = (): Storage => {
	throw new DOMException('denied', 'SecurityError');
};

describe('the places opened lately', () => {
	it('puts the one just opened first, once, and keeps at most the bound', () => {
		expect(visited([r('a'), r('b'), r('c')], r('b')).map((x) => x.id)).toEqual(['b', 'a', 'c']);
		expect(visited([r('a'), r('b')], r('c'), 2).map((x) => x.id)).toEqual(['c', 'a']);
		// A newer name replaces the one it was shown by.
		expect(visited([r('a')], { id: 'a', name: 'Renamed' })).toEqual([{ id: 'a', name: 'Renamed' }]);
	});

	it('reads what is stored and drops what is not an entry, a repeat or past the bound', () => {
		expect(parseRecents(null)).toEqual([]);
		expect(parseRecents('not json')).toEqual([]);
		expect(parseRecents('{"id":"a","name":"A"}')).toEqual([]);
		expect(
			parseRecents(JSON.stringify([r('a'), { id: 1, name: 'x' }, r('a'), 'b', r('c')])),
		).toEqual([r('a'), r('c')]);
		const many = Array.from({ length: 12 }, (_, i) => r(`d${i}`));
		expect(parseRecents(JSON.stringify(many))).toHaveLength(8);
	});

	it('keeps each kind under its own key, and lives without storage', () => {
		const storage = memory();
		writeRecents('k', 'datasets', [r('a')], () => storage);
		writeRecents('k', 'projects', [r('p')], () => storage);
		expect(readRecents('k', 'datasets', () => storage)).toEqual([r('a')]);
		expect(readRecents('k', 'projects', () => storage)).toEqual([r('p')]);
		expect(readRecents('k', 'datasets', refusing)).toEqual([]);
		expect(() => writeRecents('k', 'datasets', [r('a')], refusing)).not.toThrow();
	});

	it('merges a visit into what another tab stored since, and forgets a place no longer opened', () => {
		const storage = memory();
		const shared = () => storage;
		// Two tabs read the same list, then each opens another dataset.
		rememberVisit('k', 'datasets', r('a'), shared);
		rememberVisit('k', 'datasets', r('b'), shared);
		expect(rememberVisit('k', 'datasets', r('c'), shared).map((x) => x.id)).toEqual([
			'c',
			'b',
			'a',
		]);
		expect(forgetVisit('k', 'datasets', 'b', shared).map((x) => x.id)).toEqual(['c', 'a']);
		expect(readRecents('k', 'datasets', shared).map((x) => x.id)).toEqual(['c', 'a']);
	});
});
