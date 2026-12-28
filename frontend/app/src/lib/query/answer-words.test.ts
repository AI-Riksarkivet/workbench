import { describe, expect, it } from 'vitest';
import type { DrawnAnswer, QueryPage } from '#lib/api/query.api.ts';
import { drawnFooter, itemsLeftOut, rowsFooter } from './answer-words.ts';

/** Three rows of an answer, but for what `over` says of it. */
const page = (over: Partial<Record<keyof QueryPage, unknown>> = {}): QueryPage =>
	({
		columns: [],
		total: 3,
		offset: 0,
		limit: 100,
		answer: 'a',
		ordered: true,
		cut: null,
		left_out: [],
		rows: { length: 3 },
		...over,
	}) as unknown as QueryPage;

const CUT = { bound: 'rows an answer holds', value: '10,000' };

describe('what is said of an answer’s rows', () => {
	it('says which rows are shown, and nothing more of an answer that is whole and in an order', () => {
		expect(rowsFooter(page())).toEqual({ shown: '1–3 of 3 rows', cut: null, notes: [] });
	});

	it('says that an answer was cut, and that which of its rows were kept is by chance where it names no order', () => {
		const said = rowsFooter(page({ total: 10_000, cut: CUT, ordered: false }));

		expect(said.cut?.text).toBe('Cut: rows an answer holds, 10,000');
		expect(said.notes).toEqual([
			'The query names no order, so which rows were kept is the engine’s choice. An ORDER BY decides it.',
		]);
	});

	it('says of an answer cut to one row what it says of one cut to many', () => {
		const one = page({ total: 1, cut: CUT });

		expect(rowsFooter(one).cut?.detail).toMatch(
			/^The query answers more: only its first row is kept/,
		);
		expect(rowsFooter(page({ cut: CUT })).cut?.detail).toMatch(/only its first 3 rows are kept/);
	});

	it('names the columns left out, and the order of rows a query gave none', () => {
		expect(rowsFooter(page({ left_out: ['media'], ordered: false })).notes).toEqual([
			'Left out, since they hold media: media.',
			'The query names no order, so its rows stand in the order of their columns.',
		]);
	});
});

describe('what is said of an answer drawn', () => {
	/** An answer whose drawing holds `nodes` nodes, but for what `over` says of it. */
	const answer = (nodes: number, over: Partial<DrawnAnswer> = {}, edges = 0): DrawnAnswer =>
		({
			part: { nodes: { length: nodes }, edges: { length: edges } },
			passages: [],
			more: 0,
			named: nodes,
			missing: 0,
			every: false,
			cut: null,
			...over,
		}) as unknown as DrawnAnswer;

	it('says how much is drawn, and nothing more of an answer drawn whole', () => {
		expect(drawnFooter(answer(2), page(), '2 entities and 1 relationship')).toEqual({
			shown: '2 entities and 1 relationship',
			cut: null,
			notes: [],
		});
	});

	it('names each thing left out: rows past the bound, nodes past the most drawn, those the graph does not hold, and what the graph was not read of', () => {
		const said = drawnFooter(
			answer(500, { named: 912, missing: 12, cut: 'the first 1,000,000 relationships' }),
			page({ total: 10_000, cut: CUT }),
			'500 entities and 40 relationships',
		);

		expect(said.cut?.detail).toBe(
			'The query answers more than the 10,000 rows drawn (rows an answer holds: 10,000). The first 500 of the 900 nodes it names are drawn. 12 of the nodes it names are not in the graph as it was read. Not all of the graph was read: the first 1,000,000 relationships.',
		);
	});

	it('says that every relationship among its nodes is drawn where the viewer drew them all, and not where it drew the query’s own or there is none', () => {
		const said = (every: boolean, edges: number) =>
			drawnFooter(answer(2, { every }, edges), page(), 'two').notes;

		expect(said(true, 3)).toEqual([
			'Every relationship among these nodes is drawn, as the query returns none between them. To draw only those it matches, return them too, as in RETURN a, r, b.',
		]);
		expect([said(false, 3), said(true, 0)]).toEqual([[], []]);
	});

	it('says that the passages an answer names are listed and not drawn', () => {
		expect(drawnFooter(answer(2, { passages: ['Chunk:1'], more: 4 }), page(), 'two').notes).toEqual(
			['The 5 passages it names are not drawn: its rows are listed by them.'],
		);
	});
});

describe('what is said of an answer’s items shown on the map', () => {
	it('says that rows past the bound name items not shown, and how many items the dataset lacks', () => {
		expect(itemsLeftOut({ named: 60, missing: 0, cut: null })).toBeNull();
		expect(itemsLeftOut({ named: 10_000, missing: 12, cut: CUT })?.text).toBe(
			'Cut: rows an answer holds, 10,000 · 12 not in this dataset',
		);
	});
});
