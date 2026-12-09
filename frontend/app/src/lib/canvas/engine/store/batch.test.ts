import { Dictionary, Int32, LargeUtf8, Table, Utf8, vectorFromArray } from 'apache-arrow';
import { describe, expect, it } from 'vitest';
import { readLabelColumns, textAt, type Codes } from '#lib/gpu/labels/columns.ts';
import { buildBatchTable } from './batch.ts';

const decode = (codes: Codes): string[] => [...codes.codes].map((code) => codes.names[code]!);

describe('a batch the canvas appends', () => {
	it('codes a dictionary column by its indices, a word an appended chunk adds as the next code, and refuses a column that is not text', () => {
		const dictionary = new Dictionary(new Utf8(), new Int32());
		const loaded = new Table({
			label: vectorFromArray(['figure', null, 'Bildtext å', 'figure'], dictionary),
			status: vectorFromArray(['accepted', null, 'rejected', 'accepted'], new LargeUtf8()),
			id: vectorFromArray(['a', 'b', 'c', 'd'], new LargeUtf8()),
		});
		// A class drawn on the canvas is appended as the canvas appends it, a batch with a dictionary of its own.
		const drawn = buildBatchTable(loaded.schema, [
			{ label: 'seal', status: 'accepted', id: 'e' },
			{ label: 'figure', status: 'accepted', id: 'f' },
		]);
		const columns = readLabelColumns(loaded.concat(drawn));
		const first = loaded.getChild('label')!.data[0]!;

		// The loaded chunk's codes are its indices and its words the first names: no row's text is read for them.
		expect(columns.label.names.slice(0, 2)).toEqual(first.dictionary!.toArray());
		expect([0, 2, 3].map((i) => columns.label.codes[i])).toEqual(
			[0, 2, 3].map((i) => first.values[i]),
		);
		expect(decode(columns.label)).toEqual(['figure', '', 'Bildtext å', 'figure', 'seal', 'figure']);
		expect(columns.label.codes[5]).toBe(columns.label.codes[0]);
		expect(decode(columns.status)).toEqual([
			'accepted',
			'prediction',
			'rejected',
			'accepted',
			'accepted',
			'accepted',
		]);
		expect([0, 1, 2, 3].map((i) => textAt(columns.id, i))).toEqual(['a', 'b', 'c', 'd']);
		expect(() =>
			readLabelColumns(new Table({ label: vectorFromArray([1, 2], new Int32()) })),
		).toThrow(/'label' is Int32/);
	});
});
