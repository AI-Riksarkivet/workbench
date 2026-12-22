import { describe, expect, it } from 'vitest';
import type { Finding, IntegrityReport } from '#lib/api/datasets.api.ts';
import {
	columnFaults,
	faultsOf,
	isSound,
	namesNone,
	readText,
	reportText,
	soundText,
} from './findings.ts';

const key = (more: Partial<Finding> = {}): Finding => ({
	kind: 'key',
	table: 'chunks',
	columns: ['doc_id', 'chunk_id'],
	references: null,
	referenced_columns: [],
	rows: 7,
	read: 7,
	sampled: false,
	stopped: null,
	nulls: { doc_id: 0, chunk_id: 0 },
	keys: 0,
	bad_rows: 0,
	unchecked: null,
	examples: [],
	...more,
});
const reference = (more: Partial<Finding> = {}): Finding =>
	key({
		kind: 'reference',
		columns: ['doc_id'],
		references: 'documents',
		referenced_columns: ['doc_id'],
		nulls: { doc_id: 0 },
		...more,
	});
const report = (...findings: Finding[]): IntegrityReport => ({
	made_at: '2026-12-22T10:00:00Z',
	tables: {},
	suggested: false,
	findings,
});

describe('what a check found, in words', () => {
	it('says each fault with the rows it is about, one row and many', () => {
		const faults = faultsOf(key({ nulls: { doc_id: 1, chunk_id: 1_200 }, keys: 1, bad_rows: 2 }));

		expect(faults.map((f) => f.text)).toEqual([
			'1 row has no doc_id',
			'1,200 rows have no chunk_id',
			'1 key is held by more than one row, 2 rows in all',
		]);
		expect(faults[0]!.filters).toEqual([{ column: 'doc_id', op: 'is_null' }]);
		expect(faultsOf(reference({ keys: 3, bad_rows: 40 })).map((f) => f.text)).toEqual([
			'40 rows name 3 values that are not in documents',
		]);
	});

	it('counts a reference that names nothing as no fault, and says it', () => {
		const one = reference({ nulls: { doc_id: 1 } });

		expect(faultsOf(one)).toEqual([]);
		expect(isSound(one)).toBe(false);
		expect(namesNone(one).map((n) => n.text)).toEqual(['1 row has no doc_id, so names nothing']);
	});

	it('never says of a sample that there is nothing wrong, and says what was read of it', () => {
		const sampled = key({ rows: 40_000_000, read: 13_369_344, sampled: true });

		expect(isSound(key())).toBe(true);
		expect(isSound(sampled)).toBe(false);
		expect(soundText(sampled)).toBe(
			'No key was found twice in the rows read. There may be one in the rest.',
		);
		expect(readText(sampled)).toBe(
			'Counted in a sample: 13,369,344 of 40,000,000 rows, spread evenly over the table',
		);
		expect(readText(key())).toBeNull();
	});

	it('sums a report up: its faults, what it read in part, and what it could not check', () => {
		const unreached = reference({ keys: null, bad_rows: null, unchecked: 'the check stopped' });

		expect(reportText(report(key({ keys: 1, bad_rows: 2 }), reference()))).toBe(
			'Faults in 1 of 2 keys and references',
		);
		expect(reportText(report(key({ sampled: true }), unreached))).toBe(
			'No fault found in 1 key or reference, from part of the rows; 1 not checked',
		);
		expect(reportText(report(unreached))).toBe('Nothing could be checked');
	});

	it('marks each column with its own faults: a null on the column holding it, a repeat on every column of the key', () => {
		const marks = columnFaults(
			report(key({ nulls: { doc_id: 1, chunk_id: 0 }, keys: 1, bad_rows: 2 }), reference()),
		);

		expect([...marks].map(([at, faults]) => [at, faults.length])).toEqual([
			['chunks.doc_id', 2],
			['chunks.chunk_id', 1],
		]);
	});
});
