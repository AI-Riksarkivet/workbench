import { Float64, Int32, Table, Utf8, vectorFromArray } from 'apache-arrow';
import { describe, expect, it } from 'vitest';
import { probeRowsRead } from '@workbench/image/rows-read';
import { RowProjection } from './annotation-rows.ts';

type Cell = string | null;

/** A label table of the columns the panels read, a row each of `rows`. */
function labels(
	rows: {
		id: Cell;
		label: Cell;
		status: Cell;
		metadata?: Cell;
		model_version?: Cell;
		t?: number;
	}[],
): Table {
	const text = (pick: (row: (typeof rows)[number]) => Cell | undefined) =>
		vectorFromArray(
			rows.map((row) => pick(row) ?? null),
			new Utf8(),
		);
	return new Table({
		id: text((row) => row.id),
		label: text((row) => row.label),
		status: text((row) => row.status),
		metadata: text((row) => row.metadata),
		model_version: text((row) => row.model_version),
		confidence: vectorFromArray(
			rows.map(() => 0.5),
			new Float64(),
		),
		time_start: vectorFromArray(
			rows.map((row) => row.t ?? null),
			new Int32(),
		),
		time_end: vectorFromArray(
			rows.map((row) => (row.t === undefined ? null : row.t + 10)),
			new Int32(),
		),
	});
}

/** The rows read while `work` runs, as the browser suite's probe counts them. */
function counted(work: () => void): number {
	let read = 0;
	probeRowsRead((rows) => (read += rows));
	work();
	probeRowsRead(() => {});
	return read;
}

const none = new Map<string, string>();

describe('RowProjection', () => {
	it('projects a null cell as the panels show it: a missing id is its index, a missing word empty, a missing version none', () => {
		const table = labels([
			{ id: null, label: null, status: null, metadata: null, model_version: null },
			{
				id: 'b',
				label: 'figure',
				status: 'accepted',
				metadata: '{"order": 3}',
				model_version: 'v2',
				t: 5,
			},
		]);
		const [first, second] = RowProjection.of(table, { num: 1, den: 100 }).all(none);
		expect(first).toMatchObject({
			index: 0,
			id: '0',
			label: '',
			status: '',
			metadata: '{}',
			order: null,
			modelVersion: null,
			tStart: null,
			confidence: 0.5,
		});
		expect(second).toMatchObject({
			id: 'b',
			label: 'figure',
			status: 'accepted',
			order: 3,
			modelVersion: 'v2',
			tStart: 5,
			tEnd: 15,
			timeBase: { num: 1, den: 100 },
		});
	});

	it('keeps the rows of a table that only grew and reads the rows appended alone', () => {
		const rows = Array.from({ length: 500 }, (_, i) => ({
			id: `r${i}`,
			label: 'figure',
			status: 'accepted',
		}));
		const table = labels(rows);
		const before = RowProjection.of(table, null);
		const kept = before.all(none);
		const grown = table.concat(labels([{ id: 'new', label: 'caption', status: 'accepted' }]));
		let after: ReturnType<typeof before.all> = [];
		const read = counted(() => {
			after = RowProjection.of(grown, null, before).all(none);
		});
		expect(read).toBeLessThanOrEqual(2);
		expect(after).toHaveLength(501);
		expect(after[0]).toBe(kept[0]);
		expect(after[500]).toMatchObject({ index: 500, id: 'new', label: 'caption' });
	});

	it('projects a forgotten row again with its pending edit, and no other', () => {
		const table = labels([
			{ id: 'a', label: 'figure', status: 'accepted' },
			{ id: 'b', label: 'figure', status: 'accepted' },
		]);
		const projection = RowProjection.of(table, null);
		const [a] = projection.all(none);
		const edits = new Map([['1:label', 'caption']]);
		projection.forget(1);
		const read = counted(() => projection.all(edits));
		const [same, edited] = projection.all(edits);
		expect(read).toBe(1);
		expect(same).toBe(a);
		expect(edited).toMatchObject({ id: 'b', label: 'caption' });
	});
});
