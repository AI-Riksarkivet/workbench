/**
 * The store's pure parts: what it evicts past its budget, and a label layer moved over by the rows a save changed; and
 * the kind each listing's entry is counted under.
 */
import {
	Field,
	Float32,
	List,
	Schema,
	Table,
	Utf8,
	tableToIPC,
	vectorFromArray,
} from 'apache-arrow';
import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';

import { listDocuments, listRows } from './api';
import { DatasetDescriptorSchema, DatasetView, setActiveView } from './descriptor';
import { ArrowStore, CLAIM_MS, mergeLayer, store } from './store';

/** One answer's body: `rows` float32 values, so a body of a known size. */
function body(rows: number): Uint8Array {
	return tableToIPC(
		new Table({
			x: vectorFromArray(
				Array.from({ length: rows }, (_, i) => i),
				new Float32(),
			),
		}),
		'stream',
	);
}

/** A label table of shapes by id, each with its x. */
function labels(shapes: [string, number][]): Table {
	return new Table({
		id: vectorFromArray(
			shapes.map(([id]) => id),
			new Utf8(),
		),
		x: vectorFromArray(
			shapes.map(([, x]) => x),
			new Float32(),
		),
	});
}

const shapesOf = (table: Table): [string, number][] =>
	Array.from({ length: table.numRows }, (_, i) => [
		String(table.getChild('id')?.get(i)),
		Number(table.getChild('x')?.get(i)),
	]);

describe('ArrowStore', () => {
	it('past its budget evicts the entries no view holds, the least recently used first, and keeps what is held', () => {
		const size = body(1000).buffer.byteLength;
		const store = new ArrowStore(size * 3);
		/** Admitted for a view that shows it and lets it go. */
		const shown = (address: string) => {
			const entry = store.admit('rows', address, '"1"', body(1000));
			store.hold(entry)();
			return entry;
		};
		const a = store.admit('rows', 'a', '"1"', body(1000));
		const release = store.hold(a);
		const b = shown('b');
		const c = shown('c');
		// b is used again, so c is now the least recently used entry no view holds.
		expect(shown('b')).toBe(b);
		const d = shown('d');
		const kept = () => [a, b, c, d].filter((entry) => store.entryOf(entry.rows) === entry);
		expect(kept()).toEqual([a, b, d]);
		expect(store.stats()).toMatchObject({ bytes: size * 3, entries: 3, held: 1, evictions: 1 });
		// Released, a is the oldest use and goes at the next admission past the budget.
		release();
		shown('e');
		expect(kept()).toEqual([b, d]);
		expect(store.stats()).toMatchObject({ bytes: size * 3, entries: 3, held: 0, evictions: 2 });
	});

	it('admits a stream with no record batch, whose list column arrow-js reads with no child data', () => {
		// A table with no rows is written as its schema alone (the annotator's answer for an item with no labels yet), and
		// arrow-js reads it back as one placeholder batch whose list column has no child at all.
		const schema = new Schema([
			new Field('polygon', new List(new Field('item', new Float32(), true)), true),
		]);
		const entry = new ArrowStore(1024 * 1024).admit(
			'labels',
			'/empty',
			'1',
			tableToIPC(new Table(schema), 'stream'),
		);
		expect([entry.rows.table.numRows, entry.rows.table.schema.fields.map((f) => f.name)]).toEqual([
			0,
			['polygon'],
		]);
	});

	it('keeps an entry admitted for a reader that has not held it yet, until its first hold or its claim lapses', () => {
		vi.useFakeTimers();
		try {
			const size = body(1000).buffer.byteLength;
			const store = new ArrowStore(size * 2);
			const kept = (entry: ReturnType<typeof store.admit>) => store.entryOf(entry.rows) === entry;
			// Admitted, and its reader still on its way to holding it (an engine starting, a view not yet mounted).
			const waiting = store.admit('rows', 'waiting', '"1"', body(1000));
			store.hold(store.admit('rows', 'b', '"1"', body(1000)))();
			store.hold(store.admit('rows', 'c', '"1"', body(1000)))();
			expect(kept(waiting)).toBe(true);
			// The first hold takes the claim over, and its release lets the entry go like any other.
			const shown = (address: string) =>
				store.hold(store.admit('rows', address, '"1"', body(1000)))();
			store.hold(waiting)();
			shown('d');
			shown('e');
			expect(kept(waiting)).toBe(false);
			// A claim no reader takes up lapses, and the entry is then evicted like any other.
			const unclaimed = store.admit('rows', 'unclaimed', '"1"', body(1000));
			shown('f');
			shown('g');
			expect(kept(unclaimed)).toBe(true);
			vi.advanceTimersByTime(CLAIM_MS);
			shown('h');
			shown('i');
			expect(kept(unclaimed)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('mergeLayer', () => {
	it('puts each changed row in its place, takes out the deleted, adds the new after the rest, and copies no row', () => {
		const base = labels([
			['a', 1],
			['b', 2],
			['c', 3],
			['d', 4],
		]);
		const changes = labels([
			['c', 30],
			['e', 5],
		]);
		const moved = mergeLayer(base, changes, new Set(['b']));
		expect(shapesOf(moved)).toEqual([
			['a', 1],
			['c', 30],
			['d', 4],
			['e', 5],
		]);
		expect(shapesOf(base)).toEqual([
			['a', 1],
			['b', 2],
			['c', 3],
			['d', 4],
		]);
		const buffersOf = (t: Table) =>
			new Set(t.batches.map((b) => b.getChild('x')!.data[0]!.values.buffer));
		expect(buffersOf(moved)).toEqual(new Set([...buffersOf(base), ...buffersOf(changes)]));
	});
});

describe('a listing', () => {
	it('is counted under the kind of answer it is, never its door', async () => {
		setActiveView(
			new DatasetView(
				v.parse(DatasetDescriptorSchema, {
					id: 'acme$letters',
					tables: {},
					declared: { identity: { key_fields: ['doc_id'], doc_key: 'doc_id' } },
				}),
			),
		);
		const page = new Table({ x: vectorFromArray([1], new Float32()) });
		page.schema.metadata.set('page', JSON.stringify({ total: 1, page: 1 }));
		const answer = (() =>
			Promise.resolve(
				new Response(new Blob([new Uint8Array(tableToIPC(page, 'stream'))])),
			)) as unknown as typeof fetch;
		await listDocuments(1, 24, answer);
		await listRows(1, 24, answer);
		expect(store.stats().kinds).toMatchObject({ documents: 1, rows: 1 });
		expect(Object.keys(store.stats().kinds).filter((kind) => kind.startsWith('/'))).toEqual([]);
	});
});
