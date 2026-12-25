import {
	Field,
	Float32,
	Int32,
	List,
	Schema,
	Table,
	Utf8,
	tableToIPC,
	vectorFromArray,
} from 'apache-arrow';
import { ArrowStore } from '@workbench/explorer-api/store';
import { describe, expect, it } from 'vitest';
import { appendLabelColumns, readLabelColumns, textAt, type Codes } from './columns.ts';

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
		mask_height?: number;
		mask_width?: number;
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
		mask_height: vectorFromArray(
			rows.map((row) => row.mask_height ?? null),
			new Int32(),
		),
		mask_width: vectorFromArray(
			rows.map((row) => row.mask_width ?? null),
			new Int32(),
		),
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
		mask: '4113003MN0O031OO',
		mask_height: 5,
		mask_width: 7,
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
		expect([textAt(columns.mask, 0), textAt(columns.mask, 1)]).toEqual([null, '4113003MN0O031OO']);
		expect([[...columns.maskHeight], [...columns.maskWidth]]).toEqual([
			[0, 5, 0],
			[0, 7, 0],
		]);
	});

	it('gives a row of points that states no box the one around them, and leaves every box stated as it is', () => {
		const [a, b] = FIRST;
		const table = labels([a!, { ...b!, polygon: [6, 3, 9, 1, 2, 8] }]);
		const bare = new Table({
			...Object.fromEntries(table.schema.fields.map((f) => [f.name, table.getChild(f.name)!])),
			width: vectorFromArray([4, null], new Float32()),
			height: vectorFromArray([2, null], new Float32()),
		});
		const { x, y, width, height } = readLabelColumns(bare);
		expect([0, 1].map((i) => [x[i], y[i], width[i], height[i]])).toEqual([
			[1, 2, 4, 2],
			[2, 1, 7, 7],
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

	it('reads only the rows appended to a table it read, into the same columns a whole read gives', () => {
		const first = labels(FIRST);
		const held = readLabelColumns(first);
		const grown = first.concat(labels(SECOND));
		const appended = appendLabelColumns(held, grown, first.batches.length);
		const whole = readLabelColumns(grown);

		// The rows it held keep their codes; the appended text is coded after them.
		expect([...appended.label.codes.subarray(0, 3)]).toEqual([...held.label.codes]);
		expect([...appended.x]).toEqual([...whole.x]);
		expect([...appended.polygon.offsets]).toEqual([...whole.polygon.offsets]);
		expect([...appended.polygon.values]).toEqual([...whole.polygon.values]);
		for (const column of ['label', 'status', 'shapeType', 'group', 'source'] as const)
			expect(decode(appended[column])).toEqual(decode(whole[column]));
		expect(['a', 'b', 'c', 'd'].map((_, i) => textAt(appended.id, i))).toEqual([
			'a',
			'b',
			'c',
			'd',
		]);
		expect([textAt(appended.mask, 1), textAt(appended.mask, 3)]).toEqual([
			'4113003MN0O031OO',
			null,
		]);
		expect([...appended.maskHeight]).toEqual([...whole.maskHeight]);
		// The table it held is untouched.
		expect(held.numRows).toBe(3);
		expect(decode(held.label)).toEqual(['figure', 'Bildtext å', 'figure']);
	});
});
