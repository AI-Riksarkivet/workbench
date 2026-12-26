/**
 * The cross-filter keeps what the reader hid and picked by what it is, not by where an assembly laid it: a category by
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
import * as v from 'valibot';
import { expect, it } from 'vitest';

import { AtlasAssembly, type AtlasManifest, type AtlasPoints } from '@workbench/explorer-api';
import {
	DatasetDescriptorSchema,
	DatasetView,
	setActiveView,
} from '@workbench/explorer-api/descriptor';
import { ArrowStore } from '@workbench/explorer-api/store';
import { crossFilter, hiddenCodesOf, hiddenLabelOf, KeyIndex } from './cross-filter.svelte.ts';

const VIEW = new DatasetView(
	v.parse(DatasetDescriptorSchema, {
		id: 'acme$letters',
		tables: {
			chunks: {
				name: 'chunks',
				row_count: 6,
				version: 1,
				columns: [{ name: 'doc_id', arrow_type: 'string', nullable: false }],
				indexes: [],
			},
		},
		declared: {
			identity: { key_fields: ['doc_id', 'chunk_id'], doc_key: 'doc_id', doc_key_pattern: '.*' },
			atlas: [
				{
					name: 'umap',
					x: 'x',
					y: 'y',
					cluster: 'topic',
					table: 'chunks',
					channels: [{ name: 'collection', column: 'collection' }],
				},
			],
		},
	}),
);
setActiveView(VIEW);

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
	table.schema.metadata.set('space', 'umap');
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
		VIEW,
		'umap',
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
	const first = assembled(['a', 'b']);
	crossFilter.resetForSpace(first.keys, 'acme$letters/umap', first.assembly);
	const labels = first.points.channels.collection!.labels;
	crossFilter.toggleHidden('collection', hiddenLabelOf(labels.indexOf('Letters'), labels));
	const picked = [1, 5].map((rowid) => first.points.rowid!.lastIndexOf(rowid));
	crossFilter.setSelectedIndices(picked);

	const second = assembled(['b', 'a']);
	crossFilter.resetForSpace(second.keys, 'acme$letters/umap', second.assembly);
	const again = second.points.channels.collection!.labels;
	expect(again).not.toEqual(labels);
	expect(
		[...hiddenCodesOf(crossFilter.hiddenIn('collection'), again)].map((code) => again[code]),
	).toEqual(['Letters']);
	expect([...crossFilter.selectedIds]).not.toEqual(picked);
	expect([...crossFilter.selectedIds].map((i) => second.points.rowid![i]).sort()).toEqual([1, 5]);
});

it('finds each item’s point by its key where the keys are texts', () => {
	const { keys } = assembled(['a', 'b'], ['i', 'ii', 'iii']);
	expect(['a|i', 'a|ii', 'a|iii', 'b|i', 'b|ii', 'b|iii'].map((key) => keys.get(key))).toEqual([
		1, 2, 3, 4, 5, 6,
	]);
});

it('drops a range let go unkeyed, keeps the keys outside it, and does not overwrite a key with a restored one', () => {
	const { points } = assembled(['a', 'b']);
	// Indices 1-3 are chunk a's points (a|0 to a|2) and 4-6 chunk b's (b|0 to b|2).
	const keys = new KeyIndex();
	keys.add(points, 1, 7);
	// Pending [1, 7) is split around [3, 5): [1, 3) and [5, 7) are still keyed when read, and a|2 is the sample's.
	const split = keys.without(3, 5, new Map([['a|2', 0]]));
	expect(['a|0', 'a|1', 'a|2', 'b|0', 'b|1', 'b|2'].map((key) => split.get(key))).toEqual([
		1,
		2,
		0,
		undefined,
		5,
		6,
	]);
	// Once keyed, a key outside the range is kept, one inside is dropped, and a restored key already held is not moved.
	const keyed = new KeyIndex();
	keyed.add(points, 1, 7);
	expect(keyed.get('a|0')).toBe(1);
	const after = keyed.without(
		1,
		4,
		new Map([
			['a|0', 0],
			['b|0', 9],
		]),
	);
	expect(['a|0', 'a|1', 'b|0', 'b|1'].map((key) => after.get(key))).toEqual([0, undefined, 4, 5]);
});
