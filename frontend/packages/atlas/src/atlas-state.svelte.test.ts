/**
 * A map's state keeps what the reader hid and picked by what it is, not by where an assembly laid it: a category by
 * its label and a selection by its rows' identity keys, so two assemblies of the same points (chunks arriving in
 * another order, a sampled space's detail slots given in another order) hide and select the same things. Its index of
 * keys drops a range a sampled space let go without keying it.
 */
import {
	Dictionary,
	Float16,
	Int32,
	Int64,
	Table,
	Uint32,
	Utf8,
	tableToIPC,
	vectorFromArray,
} from 'apache-arrow';
import { ArrowStore } from '@workbench/arrow/store';
import { expect, it } from 'vitest';

import { AtlasState, hiddenCodesOf, hiddenLabelOf, KeyIndex } from './atlas-state.svelte.ts';
import { AtlasAssembly, type AtlasManifest, type AtlasPoints, type PointShape } from './points.ts';

const SHAPE: PointShape = {
	identity: ['doc_id', 'chunk_id'],
	document: 'doc_id',
	clustered: true,
	channels: ['collection'],
};

/** Points of doc `doc` with the chunk ids, row ids and collections given (a sample's with their `offset`), a text id
 *  written as the viewer writes a text key: a dictionary of the chunk's own values. */
function part(
	doc: string,
	ids: readonly (number | string)[],
	collections: string[],
	rowids: number[],
	offsets?: number[],
): Uint8Array {
	const n = ids.length;
	const texts = typeof ids[0] === 'string';
	const table = new Table({
		x: vectorFromArray(rowids, new Float16()),
		y: vectorFromArray(rowids, new Float16()),
		'key:chunk_id': vectorFromArray(
			ids,
			texts ? new Dictionary(new Utf8(), new Int32()) : new Int32(),
		),
		rowid: vectorFromArray(rowids.map(BigInt), new Int64()),
		doc: vectorFromArray(new Array<string>(n).fill(doc), new Dictionary(new Utf8(), new Int32())),
		cluster: vectorFromArray(new Array<number>(n).fill(0), new Int32()),
		'channel:collection': vectorFromArray(collections, new Dictionary(new Utf8(), new Int32())),
		...(offsets
			? {
					fragment: vectorFromArray(new Array<number>(n).fill(0), new Uint32()),
					offset: vectorFromArray(offsets, new Uint32()),
				}
			: {}),
	});
	table.schema.metadata.set('count', String(n));
	if (offsets) table.schema.metadata.set('each', '6');
	return tableToIPC(table, 'stream');
}

const ref = (id: string, start: number) => ({
	id,
	fragment: 0,
	start,
	end: start + 3,
	rows: 3,
	bytes: 1,
	box: null,
	time: null,
});

/** The points of one assembly of a sampled space's two chunks, each chunk's three keyed by `ids`, held in its detail
 *  slots in the `order` they arrive. */
function assembled(
	order: string[],
	ids: readonly (number | string)[] = [0, 1, 2],
): {
	assembly: AtlasAssembly;
	points: AtlasPoints;
	keys: KeyIndex;
} {
	const chunks = { a: ref('a', 0), b: ref('b', 3) } as const;
	const bytes = {
		a: part('a', ids, ['Letters', 'Letters', 'Maps'], [0, 1, 2]),
		b: part('b', ids, ['Maps', 'Deeds', 'Deeds'], [3, 4, 5]),
	} as const;
	const sample = part('b', ids.slice(2), ['Deeds'], [5], [5]);
	const manifest: AtlasManifest = {
		count: 6,
		chunks: [chunks.a, chunks.b],
		box: null,
		whole: 1,
		detail: 6,
		version: '1@2026-12-21T09:00:00Z',
	};
	const store = new ArrowStore();
	const assembly = new AtlasAssembly(
		manifest,
		SHAPE,
		store.admit('atlas-sample', 's', 's', sample),
	);
	for (const id of order as ('a' | 'b')[])
		assembly.add(chunks[id], store.admit('atlas-chunk', id, id, bytes[id]));
	const points = assembly.points();
	const keys = new KeyIndex();
	// The sample's one point (index 0) is hidden while chunk `b` draws it, so only the chunks' points are keyed.
	keys.add(points, 1, points.count);
	return { assembly, points, keys };
}

it('hides the same category and selects the same rows in two assemblies whose chunks arrived in opposite orders', () => {
	const state = new AtlasState();
	const first = assembled(['a', 'b']);
	state.points = first.points;
	state.resetForSpace(first.keys, 'acme$letters/umap', first.assembly);
	const labels = first.points.channels!.collection!.labels;
	state.toggleHidden('collection', hiddenLabelOf(labels.indexOf('Letters'), labels));
	const picked = [1, 5].map((rowid) => first.points.rowid!.lastIndexOf(rowid));
	state.setSelectedIndices(picked);

	const second = assembled(['b', 'a']);
	state.points = second.points;
	state.resetForSpace(second.keys, 'acme$letters/umap', second.assembly);
	const again = second.points.channels!.collection!.labels;
	expect(again).not.toEqual(labels);
	expect(
		[...hiddenCodesOf(state.hiddenIn('collection'), again)].map((code) => again[code]),
	).toEqual(['Letters']);
	expect([...state.selectedIds]).not.toEqual(picked);
	expect([...state.selectedIds].map((i) => second.points.rowid![i]).sort()).toEqual([1, 5]);
});

it('lights a filter’s matches among the points held as others come and go, and selects of a lasso those alone while it is on', () => {
	const state = new AtlasState();
	const { assembly, points, keys } = assembled(['a']);
	const lit = (): number[] =>
		[...state.points!.rowid!].filter((_, i) => state.matches!.mask[i] === 1).sort();
	state.setFilterRows((rowid) => [1, 3, 5].includes(rowid));
	state.points = points;
	state.resetForSpace(keys, 'acme$letters/umap', assembly);
	// Row 5 is the sample's, drawn until its own chunk is.
	expect([lit(), state.matches!.count]).toEqual([[1, 5], 2]);

	const whole = assembled(['a', 'b']);
	state.points = whole.points;
	state.resetForSpace(whole.keys, 'acme$letters/umap', whole.assembly);
	expect([lit(), state.matches!.count]).toEqual([[1, 3, 5], 3]);

	const every = [...whole.points.rowid!.keys()];
	state.setSelectedIndices(every);
	expect(state.selectedRowids()!.sort()).toEqual([1, 3, 5]);
	expect(state.picked!.stands).toHaveLength(3);

	state.setFilter(['a|1', 'b|9']);
	expect([lit(), state.matches!.count]).toEqual([[1], 1]);
	expect(state.selectedRowids()).toEqual([1]);
	expect(state.picked!.stands).toHaveLength(1);
	state.setFilter([]);
	expect([state.hasSelection, state.picked]).toEqual([false, null]);
	expect(state.gestureRowids()!.sort()).toEqual([0, 1, 2, 3, 4, 5]);

	state.clearFilter();
	expect(state.selectedRowids()!.sort()).toEqual([0, 1, 2, 3, 4, 5]);
	expect(state.picked!.rowids!.toSorted()).toEqual([0, 1, 2, 3, 4, 5]);
});

it('finds each item’s point by its key where the keys are texts', () => {
	const { keys } = assembled(['a', 'b'], ['i', 'ii', 'iii']);
	expect(['a|i', 'a|ii', 'a|iii', 'b|i', 'b|ii', 'b|iii'].map((key) => keys.get(key))).toEqual([
		1, 2, 3, 4, 5, 6,
	]);
});

it('finds no point of a range let go but the sample point drawn again for it, and every other as before', () => {
	const { points } = assembled(['a', 'b']);
	// Index 0 is the sample's b|2, 1-3 are chunk a's points (a|0 to a|2) and 4-6 chunk b's (b|0 to b|2).
	const all = ['a|0', 'a|1', 'a|2', 'b|0', 'b|1', 'b|2'];
	for (const read of [false, true]) {
		const keys = new KeyIndex();
		keys.add(points, 1, 7);
		if (read) expect(all.map((key) => keys.get(key))).toEqual([1, 2, 3, 4, 5, 6]);
		const some = keys.without(5, 6, points, [0]);
		expect(all.map((key) => some.get(key))).toEqual([1, 2, 3, 4, undefined, 6]);
		const none = some.without(4, 7, points, []);
		expect(all.map((key) => none.get(key))).toEqual([1, 2, 3, undefined, undefined, 0]);
	}
});

it('finds a point’s own chunk’s copy rather than the sample’s it stands in for, looked up before the chunk came or not', () => {
	const { points } = assembled(['a', 'b']);
	// Index 0 is the sample's b|2, hidden once chunk b draws it at index 6.
	for (const early of [false, true]) {
		const keys = new KeyIndex();
		keys.add(points, 0, 1);
		if (early) expect(keys.get('b|2')).toBe(0);
		keys.add(points, 1, 7);
		expect(keys.get('b|2')).toBe(6);
	}
});

it('makes a key of no point outside the document looked up, and finds one that arrives later', () => {
	const { points } = assembled(['a', 'b']);
	const named: number[] = [];
	const watched = {
		...points,
		identity: (i: number) => {
			named.push(i);
			return points.identity(i);
		},
	};
	const keys = new KeyIndex();
	keys.add(watched, 1, 6);
	expect([keys.get('b|0'), keys.get('b|2'), keys.get('c|0')]).toEqual([4, undefined, undefined]);
	keys.add(watched, 6, 7);
	expect(keys.get('b|2')).toBe(6);
	expect(named.toSorted()).toEqual([4, 5, 6]);
});

it('finds a point whose document or own id holds what joins a key', () => {
	const chunk = ref('x', 0);
	const manifest: AtlasManifest = {
		count: 3,
		chunks: [chunk],
		box: null,
		whole: 3,
		detail: 0,
		version: null,
	};
	const store = new ArrowStore();
	const assembly = new AtlasAssembly(manifest, SHAPE);
	const bytes = part('box|7', ['p', 'q|r', 's'], ['Maps', 'Maps', 'Maps'], [0, 1, 2]);
	assembly.add(chunk, store.admit('atlas-chunk', 'x', 'x', bytes));
	const points = assembly.points();
	const keys = new KeyIndex();
	keys.add(points, 0, 3);
	expect(keys.keysOf(Int32Array.of(0, 1, 2)).map((key) => keys.get(key!))).toEqual([0, 1, 2]);
});
