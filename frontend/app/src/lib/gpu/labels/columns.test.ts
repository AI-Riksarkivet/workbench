import {
	Dictionary,
	Field,
	Float32,
	Int32,
	LargeUtf8,
	List,
	Schema,
	Table,
	Utf8,
	tableToIPC,
	vectorFromArray,
} from 'apache-arrow';
import { ArrowStore } from '@workbench/explorer-api/store';
import { describe, expect, it } from 'vitest';
import { readLabelColumns, textAt, type Codes } from './columns.ts';

/** A label table built here, with the columns the annotator's wire table carries that the canvas reads. */
function labels(
	rows: {
		id: string;
		shape_type: string | null;
		x: number;
		polygon: number[] | null;
		status: string | null;
		label: string | null;
		mask?: string | null;
	}[],
): Table {
	const text = (pick: (row: (typeof rows)[number]) => string | null | undefined) =>
		vectorFromArray(
			rows.map((row) => pick(row) ?? null),
			new Utf8(),
		);
	return new Table({
		id: text((row) => row.id),
		shape_type: text((row) => row.shape_type),
		x: vectorFromArray(
			rows.map((row) => row.x),
			new Float32(),
		),
		y: vectorFromArray(
			rows.map((row) => row.x + 1),
			new Float32(),
		),
		width: vectorFromArray(
			rows.map(() => 4),
			new Float32(),
		),
		height: vectorFromArray(
			rows.map(() => 2),
			new Float32(),
		),
		polygon: vectorFromArray(
			rows.map((row) => row.polygon),
			new List(new Field('item', new Float32(), true)),
		),
		status: text((row) => row.status),
		label: text((row) => row.label),
		mask: text((row) => row.mask),
	});
}

const decode = (codes: Codes): string[] => [...codes.codes].map((code) => codes.names[code]!);

const FIRST = [
	{ id: 'a', shape_type: 'bbox', x: 1, polygon: [], status: 'accepted', label: 'figure' },
	{
		id: 'b',
		shape_type: 'polygon',
		x: 2,
		polygon: [0, 0, 4, 0, 4, 2],
		status: null,
		label: 'Bildtext å',
		mask: 'data:image/png;base64,AA==',
	},
	{ id: 'c', shape_type: null, x: 3, polygon: null, status: 'prediction', label: 'figure' },
];
const SECOND = [
	{ id: 'd', shape_type: 'bbox', x: 4, polygon: [9, 8, 7, 6], status: 'accepted', label: '' },
];

describe('a label table read as columns', () => {
	it('reads one chunk with its floats as views of the buffer, and its text as one code per distinct text', () => {
		const table = labels(FIRST);
		const columns = readLabelColumns(table);

		expect(columns.numRows).toBe(3);
		expect(columns.x.buffer).toBe(table.getChild('x')!.data[0]!.values.buffer);
		expect([...columns.x]).toEqual([1, 2, 3]);
		expect([...columns.polygon.offsets]).toEqual([0, 0, 6, 6]);
		expect([...columns.polygon.values]).toEqual([0, 0, 4, 0, 4, 2]);
		// Equal text is one code; a null status is the proposal the annotator writes it as, and shares that code.
		expect(decode(columns.label)).toEqual(['figure', 'Bildtext å', 'figure']);
		expect(columns.label.codes[0]).toBe(columns.label.codes[2]);
		expect(decode(columns.status)).toEqual(['accepted', 'prediction', 'prediction']);
		expect(columns.status.names).toHaveLength(2);
		expect(decode(columns.shapeType)).toEqual(['bbox', 'polygon', '']);
		// A column the table lacks reads as every row null.
		expect(decode(columns.group)).toEqual(['', '', '']);
		expect([textAt(columns.mask, 0), textAt(columns.mask, 1)]).toEqual([
			null,
			'data:image/png;base64,AA==',
		]);
	});

	it('reads a table grown by concat (several chunks) as the same columns, a null polygon empty', () => {
		const grown = labels(FIRST).concat(labels(SECOND));
		const columns = readLabelColumns(grown);

		expect(grown.getChild('x')!.data).toHaveLength(2);
		expect([...columns.x]).toEqual([1, 2, 3, 4]);
		expect([...columns.polygon.offsets]).toEqual([0, 0, 6, 6, 10]);
		expect([...columns.polygon.values]).toEqual([0, 0, 4, 0, 4, 2, 9, 8, 7, 6]);
		expect(decode(columns.label)).toEqual(['figure', 'Bildtext å', 'figure', '']);
		expect(decode(columns.status)).toEqual(['accepted', 'prediction', 'prediction', 'accepted']);
		expect(['a', 'b', 'c', 'd'].map((_, i) => textAt(columns.id, i))).toEqual(['a', 'b', 'c', 'd']);

		// An item with no labels yet is answered as its schema alone, which arrow-js reads as a placeholder batch whose
		// list column has no child data; a shape drawn on it is appended as a second chunk.
		const listOfFloats = new List(new Field('item', new Float32(), true));
		const empty = new ArrowStore(1024 * 1024).admit(
			'labels',
			'/empty',
			'1',
			tableToIPC(new Table(new Schema([new Field('polygon', listOfFloats, true)])), 'stream'),
		).rows.table;
		const drawn = empty.concat(
			new Table({
				polygon: vectorFromArray(
					[[1, 2, 3, 4, 5, 6]],
					new List(new Field('item', new Float32(), true)),
				),
			}),
		);
		expect([...readLabelColumns(drawn).polygon.values]).toEqual([1, 2, 3, 4, 5, 6]);
	});

	it('reads a dictionary-encoded and a large text column as their text, and refuses a column that is not text', () => {
		const table = new Table({
			label: vectorFromArray(
				['figure', null, 'Bildtext å', 'figure'],
				new Dictionary(new Utf8(), new Int32()),
			),
			status: vectorFromArray(['accepted', null, 'rejected', 'accepted'], new LargeUtf8()),
			id: vectorFromArray(['a', 'b', 'c', 'd'], new LargeUtf8()),
		});
		const columns = readLabelColumns(table);

		expect(decode(columns.label)).toEqual(['figure', '', 'Bildtext å', 'figure']);
		expect(decode(columns.status)).toEqual(['accepted', 'prediction', 'rejected', 'accepted']);
		expect([0, 1, 2, 3].map((i) => textAt(columns.id, i))).toEqual(['a', 'b', 'c', 'd']);
		expect(() =>
			readLabelColumns(new Table({ label: vectorFromArray([1, 2], new Int32()) })),
		).toThrow(/'label' is Int32/);
	});
});
