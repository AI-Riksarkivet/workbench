/**
 * The atlas's points arrive as chunks: each is written at its place in the manifest's order whichever arrives first,
 * one code a label across chunks; a sampled space draws its sample first, holds the chunks that fill the view in its
 * detail arena, hides the sample points they hold, and gives their room back when released; a chunk is decoded only when
 * every per-point column holds one value per point, and one that disagrees with its own count is refused, naming the
 * column, rather than drawn.
 */
import {
	Dictionary,
	Float16,
	Float32,
	Int32,
	Int64,
	Table,
	Uint32,
	Utf8,
	tableToIPC,
	vectorFromArray,
	type Vector,
} from 'apache-arrow';
import { ArrowStore } from '@workbench/arrow/store';
import { describe, expect, it } from 'vitest';

import { AtlasAssembly, type AtlasManifest, type PointShape } from './points.ts';

const SHAPE: PointShape = {
	identity: ['doc_id', 'chunk_id'],
	document: 'doc_id',
	clustered: true,
	channels: ['collection'],
};

/** The viewer's `encode_points` shape for three points, with `count` as given and the box they lie in. */
function payload(
	count: string,
	{
		docs = ['a', 'a', 'b'],
		collections = ['Letters', 'Letters', 'Maps'],
		first = 0n,
		x = vectorFromArray([0.5, 1.5, -2], new Float16()) as Vector,
		chunks = vectorFromArray([0, 1, 0], new Int32()) as Vector,
		more = {} as Record<string, Vector>,
	} = {},
): Uint8Array {
	const table = new Table({
		x,
		y: vectorFromArray([1, -1, 0.25], new Float16()),
		'key:chunk_id': chunks,
		rowid: vectorFromArray([first, first + 1n, first + 2n], new Int64()),
		doc: vectorFromArray(docs, new Dictionary(new Utf8(), new Int32())),
		cluster: vectorFromArray([0, 0, 1], new Int32()),
		'channel:collection': vectorFromArray(collections, new Dictionary(new Utf8(), new Int32())),
		...more,
	});
	table.schema.metadata.set('count', count);
	for (const [key, value] of Object.entries({ min_x: -2, min_y: -1, max_x: 1.5, max_y: 1 }))
		table.schema.metadata.set(key, String(value));
	return tableToIPC(table, 'stream');
}

/** A sample of two points of a space of two chunks of three, the first of each. */
function samplePayload(): Uint8Array {
	const sample = new Table({
		x: vectorFromArray([0.5, -2], new Float16()),
		y: vectorFromArray([1, 0.25], new Float16()),
		'key:chunk_id': vectorFromArray([0, 0], new Int32()),
		rowid: vectorFromArray([0n, 5n], new Int64()),
		doc: vectorFromArray(['a', 'b'], new Dictionary(new Utf8(), new Int32())),
		cluster: vectorFromArray([0, 1], new Int32()),
		'channel:collection': vectorFromArray(
			['Letters', 'Maps'],
			new Dictionary(new Utf8(), new Int32()),
		),
		fragment: vectorFromArray([0, 0], new Uint32()),
		offset: vectorFromArray([0, 5], new Uint32()),
	});
	sample.schema.metadata.set('count', '2');
	sample.schema.metadata.set('each', '3');
	return tableToIPC(sample, 'stream');
}

/** One chunk of three points, as its manifest lists it. */
const chunk = (id: string) => ({
	id,
	fragment: 0,
	start: 0,
	end: 3,
	rows: 3,
	bytes: 1,
	box: null,
	time: null,
});

/** The points of `bytes`, written into an assembly whose manifest lists one chunk of three. */
const decodeAtlasPoints = (bytes: Uint8Array, shape = SHAPE) => {
	const assembly = new AtlasAssembly(
		{ count: 3, chunks: [chunk('only')], box: null, whole: 3, detail: 0, version: null },
		shape,
	);
	assembly.add(chunk('only'), new ArrowStore().admit('atlas-chunk', 'only', 'only', bytes));
	return assembly.points();
};

describe('AtlasAssembly', () => {
	it('writes each chunk at its place in the manifest whichever arrives first, one code a label across chunks', () => {
		const manifest: AtlasManifest = {
			count: 6,
			chunks: [chunk('first'), chunk('second')],
			box: null,
			whole: 6,
			detail: 0,
			version: null,
		};
		const store = new ArrowStore();
		const assembly = new AtlasAssembly(manifest, SHAPE);
		const second = payload('3', {
			docs: ['c', 'c', 'a'],
			collections: ['Maps', 'Maps', 'Letters'],
			first: 3n,
			// Metres, as the viewer sends what half a float cannot hold.
			x: vectorFromArray([674000.5, 674001.25, -2], new Float32()),
		});
		assembly.add(chunk('second'), store.admit('atlas-chunk', 'second', 'second', second));
		const half = assembly.points();
		expect(Array.from(half.loaded!)).toEqual([0, 0, 0, 1, 1, 1]);
		assembly.add(chunk('first'), store.admit('atlas-chunk', 'first', 'first', payload('3')));
		const points = assembly.points();
		expect(points.rowid).toEqual([0, 1, 2, 3, 4, 5]);
		expect(Array.from(points.x)).toEqual([0.5, 1.5, -2, 674000.5, 674001.25, -2]);
		expect(Array.from(points.doc).map((code) => points.docs[code])).toEqual([
			'a',
			'a',
			'b',
			'c',
			'c',
			'a',
		]);
		expect(Array.from(points.channels.collection!.codes)).toEqual([1, 1, 0, 0, 0, 1]);
		expect(points.channels.collection!.labels).toEqual(['Maps', 'Letters']);
	});

	it('is one map’s at a time: a second map’s takes a chunk the first holds, and what either lets go stays the other’s', () => {
		const store = new ArrowStore();
		const sample = store.admit('atlas-sample', 'all', 'all', samplePayload());
		const manifest: AtlasManifest = {
			count: 3,
			chunks: [chunk('only')],
			box: null,
			whole: 1,
			detail: 3,
			version: null,
		};
		const entry = store.admit('atlas-chunk', 'only', 'only', payload('3'));
		const assembly = new AtlasAssembly(manifest, SHAPE, sample);
		const [first, second] = [assembly.take(), assembly.take()];
		expect(first.add(chunk('only'), entry)).not.toBeNull();
		expect(second.add(chunk('only'), entry)).not.toBeNull();
		first.release('only');
		expect([first.has('only'), second.has('only')]).toEqual([false, true]);
		// Once the first map is gone, the next draws what it left.
		first.leave();
		expect(assembly.take()).toBe(first);
	});

	it('reads points that belong to no document, each named by its key alone once it has arrived', () => {
		const table = new Table({
			x: vectorFromArray([0.5, 1.5, -2], new Float32()),
			y: vectorFromArray([1, -1, 0.25], new Float32()),
			'key:chunk_id': vectorFromArray([0, 1, 0], new Int32()),
		});
		const assembly = new AtlasAssembly(
			{
				count: 6,
				chunks: [chunk('late'), chunk('here')],
				box: null,
				whole: 6,
				detail: 0,
				version: null,
			},
			{ identity: ['chunk_id'], clustered: false, channels: [] },
		);
		assembly.add(
			chunk('here'),
			new ArrowStore().admit('atlas-chunk', 'here', 'here', tableToIPC(table, 'stream')),
		);
		const points = assembly.points();
		expect([0, 3, 4].map((i) => points.identity(i))).toEqual([null, [0], [1]]);
	});

	it('names a point by the digits of a key no number holds, as its row is named', () => {
		const chunks = vectorFromArray([0n, 9007199254740993n, 2n], new Int64());
		const points = decodeAtlasPoints(payload('3', { chunks }), SHAPE);
		expect(points.keys['chunk_id']).toEqual([0, '9007199254740993', 2]);
	});

	it('reads a key called rowid and a channel called doc as those, beside each chunk’s own', () => {
		const sent = payload('3', {
			more: {
				'key:rowid': vectorFromArray([70, 71, 72], new Int32()),
				'channel:doc': vectorFromArray(['x', 'y', 'x'], new Dictionary(new Utf8(), new Int32())),
			},
		});
		const points = decodeAtlasPoints(sent, {
			identity: ['doc_id', 'rowid'],
			document: 'doc_id',
			clustered: true,
			channels: ['doc'],
		});
		expect([points.keys['rowid'], points.rowid]).toEqual([
			[70, 71, 72],
			[0, 1, 2],
		]);
		expect([points.channels['doc']!.labels, points.docs]).toEqual([
			['x', 'y'],
			['a', 'b'],
		]);
	});

	it('draws a sampled space’s sample first, holds the chunks that fill the view in its arena, and gives their room back', () => {
		const store = new ArrowStore();
		// As the viewer lists a table with no zone map: no chunk's box is known until it arrives, and until then the box its
		// sample points lie in stands for it.
		const near = chunk('near');
		const far = { ...chunk('far'), start: 3, end: 6 };
		const assembly = new AtlasAssembly(
			{ count: 6, chunks: [near, far], box: null, whole: 4, detail: 3, version: null },
			SHAPE,
			store.admit('atlas-sample', 's', 's', samplePayload()),
		);
		expect([assembly.points().count, Array.from(assembly.points().loaded!)]).toEqual([
			5,
			[1, 1, 0, 0, 0],
		]);
		expect(assembly.boxOf(far)).toEqual({ minX: -2, minY: 0.25, maxX: -2, maxY: 0.25 });
		// The arena holds one chunk: the one whose sample points the view holds.
		expect([...assembly.wanted({ minX: -3, minY: 0, maxX: -1, maxY: 1 })]).toEqual(['far']);
		expect(
			assembly.add(far, store.admit('atlas-chunk', 'far', 'far', payload('3', { first: 3n }))),
		).toEqual([2, 5]);
		// Once it arrived, the box its own metadata says stands for it, and for the space's with the sample's.
		expect(assembly.boxOf(far)).toEqual({ minX: -2, minY: -1, maxX: 1.5, maxY: 1 });
		expect(assembly.box).toEqual({ minX: -2, minY: -1, maxX: 1.5, maxY: 1 });
		// The sample point the far chunk holds is hidden: drawn by no flag and counted in no cluster.
		expect(Array.from(assembly.points().loaded!)).toEqual([1, 0, 1, 1, 1]);
		expect(Array.from(assembly.points().cluster!)).toEqual([0, -1, 0, 0, 1]);
		// What the sample says of the whole is asked of all of it, that point included.
		const { codesOf } = assembly.points().sample!;
		expect([Array.from(codesOf(null)), Array.from(codesOf('collection'))]).toEqual([
			[0, 1],
			[0, 1],
		]);
		expect(assembly.add(near, store.admit('atlas-chunk', 'near', 'near', payload('3')))).toBeNull();
		expect(assembly.release('far')).toEqual([2, 5]);
		expect(Array.from(assembly.points().loaded!)).toEqual([1, 1, 0, 0, 0]);
		expect(Array.from(assembly.points().cluster!)).toEqual([0, 1, -1, -1, -1]);
		expect(assembly.add(near, store.admit('atlas-chunk', 'near', 'near', payload('3')))).toEqual([
			2, 5,
		]);
		expect(assembly.points().total).toBe(6);
	});

	it('finds a chunk the view wants room once those it left are released, whatever sizes held the arena before', () => {
		const store = new ArrowStore();
		/** `n` points on the line y = 0.5, all of doc `a`, first row id `first`. */
		const points = (n: number, first: number, more: Record<string, unknown> = {}): Uint8Array => {
			const table = new Table({
				x: vectorFromArray(
					Array.from({ length: n }, (_, i) => i * 0.1),
					new Float16(),
				),
				y: vectorFromArray(new Array<number>(n).fill(0.5), new Float16()),
				'key:chunk_id': vectorFromArray(
					Array.from({ length: n }, (_, i) => i),
					new Int32(),
				),
				rowid: vectorFromArray(
					Array.from({ length: n }, (_, i) => BigInt(first + i)),
					new Int64(),
				),
				doc: vectorFromArray(
					new Array<string>(n).fill('a'),
					new Dictionary(new Utf8(), new Int32()),
				),
				cluster: vectorFromArray(new Array<number>(n).fill(0), new Int32()),
				...more,
			} as never);
			table.schema.metadata.set('count', String(n));
			table.schema.metadata.set('each', '9');
			return tableToIPC(table, 'stream');
		};
		const ref = (id: string, rows: number, start: number, far = false) => ({
			...chunk(id),
			start,
			end: start + rows,
			rows,
			box: far
				? { minX: 10, minY: 10, maxX: 11, maxY: 11 }
				: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
		});
		const chunks = [ref('X', 2, 0, true), ref('Y', 2, 2), ref('Z', 2, 4, true), ref('C', 3, 6)];
		const sample = points(1, 0, {
			fragment: vectorFromArray([0], new Uint32()),
			offset: vectorFromArray([0], new Uint32()),
		});
		const assembly = new AtlasAssembly(
			{ count: 9, chunks, box: null, whole: 1, detail: 6, version: null },
			SHAPE,
			store.admit('atlas-sample', 's', 's', sample),
		);
		const entry = (id: string, n: number, first: number) =>
			store.admit('atlas-chunk', id, id, points(n, first));
		expect(assembly.add(chunks[0]!, entry('X', 2, 0))).not.toBeNull();
		expect(assembly.add(chunks[1]!, entry('Y', 2, 2))).not.toBeNull();
		assembly.release('X');
		// C is wanted beside Y, and finds room though the arena held chunks of other sizes.
		expect([...assembly.wanted({ minX: 0, minY: 0, maxX: 1, maxY: 1 })].sort()).toEqual(['C', 'Y']);
		expect(assembly.add(chunks[3]!, entry('C', 3, 6))).not.toBeNull();
		// The sample point X held is drawn again, and Y and C draw theirs.
		expect(Array.from(assembly.points().loaded!).reduce((a, b) => a + b, 0)).toBe(1 + 2 + 3);
	});

	it('refuses a payload whose columns disagree with its count, naming the column', () => {
		expect(() => decodeAtlasPoints(payload('4'), SHAPE)).toThrow(
			'malformed atlas answer: column x holds 3 values for 4 points',
		);
	});

	it('refuses a count that is no row count', () => {
		expect(() => decodeAtlasPoints(payload('many'), SHAPE)).toThrow(/count many is no row count/);
	});
});
