import { beforeEach, describe, expect, it } from 'vitest';
import type { DatasetFacts } from '#lib/api/datasets.api.ts';
import { plain } from './plain.svelte.ts';

// The rows of a set-up graph's selection, as the Rows panel names them.

describe('the rows of several nodes of a set-up graph', () => {
	beforeEach(() => plain.setUp('graph', { shape: 'edges', source: 'src', target: 'dst' }));

	const nodes = (n: number): string[] => Array.from({ length: n }, (_, i) => `s:${i}`);

	it('are of every one of them, up to the most a read names', () => {
		plain.pickNodes(nodes(100), 'Uppsala and its neighbours');
		expect(plain.node).toMatchObject({ name: 'Uppsala and its neighbours' });
		expect(plain.node).toHaveProperty('with.length', 99);
	});

	it('leave the node whose detail is open the one an address names', () => {
		plain.pickNodes(nodes(2), 'Uppsala to Lübeck');
		expect(plain.linked).toBeNull();
		plain.pickNode('graph', 's:Kalmar', 'Kalmar');
		plain.pickNodes(nodes(2), 'linked to Kalmar');
		expect(plain.linked).toEqual({ of: 'graph', id: 's:Kalmar' });
	});

	it('are of the first past that, and say so', () => {
		plain.pickNodes(nodes(131), 'Uppsala and its neighbours');
		expect(plain.node).toMatchObject({
			name: 'the first 100 of the 131 nodes of Uppsala and its neighbours',
		});
		expect(plain.node).toHaveProperty('with.length', 99);
	});
});

describe('a Refresh of a table written again', () => {
	const facts = (version: number, stable_row_ids: boolean, at = version): DatasetFacts =>
		({
			id: 'scans~',
			stamped: false,
			tables: {
				scans: { version, committed_at: `2026-12-01T00:0${at}:00Z`, stable_row_ids },
			},
		}) as unknown as DatasetFacts;
	/** What stands after `then` is read in place of version 1, with row 7 open and its similar rows listed. */
	const refreshed = (first: DatasetFacts, then: DatasetFacts) => {
		plain.open(first);
		plain.opened = { table: 'scans', rowid: 7, qualified: 'scans', ...first.tables['scans']! };
		plain.similarTo(7);
		const lost = plain.open(then, 'scans', { keep: true });
		return { said: lost !== null, open: plain.opened?.version ?? null, near: plain.rows.near };
	};

	it('keeps the row open where a row keeps its id', () => {
		expect(refreshed(facts(1, true), facts(2, true))).toEqual({ said: false, open: 2, near: 7 });
	});

	it('lets the row go, and says so, where a write changes its id or the table was made again', () => {
		const gone = { said: true, open: null, near: null };
		expect(refreshed(facts(1, false), facts(2, false))).toEqual(gone);
		expect(refreshed(facts(3, true), facts(1, true, 5))).toEqual(gone);
	});

	it('keeps the row open where the table is the one read', () => {
		expect(refreshed(facts(1, false), facts(1, false))).toEqual({ said: false, open: 1, near: 7 });
	});
});
