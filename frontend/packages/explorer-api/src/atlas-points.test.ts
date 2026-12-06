/**
 * The atlas's points arrive as chunks: each is written at its place in the manifest's order whichever arrives first,
 * its codes read against the manifest's labels; a chunk is decoded only when every per-point column holds one value per
 * point, and one that disagrees with its own count is refused, naming the column, rather than drawn.
 */
import {
	Dictionary,
	Float16,
	Int32,
	Int64,
	Table,
	Utf8,
	tableToIPC,
	vectorFromArray,
} from 'apache-arrow';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { ApiError, AtlasAssembly, type AtlasManifest } from './api';
import { ArrowStore } from './store';
import { DatasetDescriptorSchema, DatasetView } from './descriptor';

const VIEW = new DatasetView(
	v.parse(DatasetDescriptorSchema, {
		id: 'acme$letters',
		tables: {
			chunks: {
				name: 'chunks',
				row_count: 3,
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

/** The viewer's `encode_points` shape for three points, with `count` as given. */
function payload(
	count: string,
	{ docs = ['a', 'a', 'b'], collections = ['Letters', 'Letters', 'Maps'], first = 0n } = {},
): Uint8Array {
	const table = new Table({
		x: vectorFromArray([0.5, 1.5, -2], new Float16()),
		y: vectorFromArray([1, -1, 0.25], new Float16()),
		chunk_id: vectorFromArray([0, 1, 0], new Int32()),
		rowid: vectorFromArray([first, first + 1n, first + 2n], new Int64()),
		doc: vectorFromArray(docs, new Dictionary(new Utf8(), new Int32())),
		cluster: vectorFromArray([0, 0, 1], new Int32()),
		collection: vectorFromArray(collections, new Dictionary(new Utf8(), new Int32())),
	});
	table.schema.metadata.set('count', count);
	table.schema.metadata.set('space', 'umap');
	return tableToIPC(table, 'stream');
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

/** `bytes` written into an assembly whose manifest lists one chunk of three points. */
const decodeAtlasPoints = (bytes: Uint8Array, view: DatasetView, space: string) =>
	new AtlasAssembly(
		{ count: 3, chunks: [chunk('only')], labels: {}, box: { minX: 0, minY: 0, maxX: 1, maxY: 1 } },
		view,
		space,
	).add(chunk('only'), new ArrowStore().admit('atlas-chunk', 'only', 'only', bytes));

describe('AtlasAssembly', () => {
	it('writes each chunk at its place in the manifest whichever arrives first, its codes the manifest’s', () => {
		const manifest: AtlasManifest = {
			count: 6,
			chunks: [chunk('first'), chunk('second')],
			labels: { collection: ['Letters', 'Maps'] },
			box: { minX: -2, minY: -1, maxX: 1.5, maxY: 1 },
		};
		const store = new ArrowStore();
		const assembly = new AtlasAssembly(manifest, VIEW, 'umap');
		const second = payload('3', {
			docs: ['c', 'c', 'a'],
			collections: ['Maps', 'Maps', 'Letters'],
			first: 3n,
		});
		assembly.add(chunk('second'), store.admit('atlas-chunk', 'second', 'second', second));
		const half = assembly.points();
		expect(Array.from(half.loaded!)).toEqual([0, 0, 0, 1, 1, 1]);
		assembly.add(chunk('first'), store.admit('atlas-chunk', 'first', 'first', payload('3')));
		const points = assembly.points();
		expect(points.rowid).toEqual([0, 1, 2, 3, 4, 5]);
		expect(Array.from(points.x)).toEqual([0.5, 1.5, -2, 0.5, 1.5, -2]);
		expect(Array.from(points.doc).map((code) => points.docs[code])).toEqual([
			'a',
			'a',
			'b',
			'c',
			'c',
			'a',
		]);
		expect(Array.from(points.channels.collection!.codes)).toEqual([0, 0, 1, 1, 1, 0]);
		expect(points.channels.collection!.labels).toEqual(['Letters', 'Maps']);
	});

	it('refuses a payload whose columns disagree with its count, naming the column', () => {
		expect(() => decodeAtlasPoints(payload('4'), VIEW, 'umap')).toThrow(
			new ApiError(
				502,
				'malformed /api/atlas/points payload: column x holds 3 values for 4 points',
			),
		);
	});

	it('refuses a count that is no row count', () => {
		expect(() => decodeAtlasPoints(payload('many'), VIEW, 'umap')).toThrow(
			/count many is no row count/,
		);
	});
});
