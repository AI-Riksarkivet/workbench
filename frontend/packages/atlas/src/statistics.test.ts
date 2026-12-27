import { ArrowStore } from '@workbench/arrow/store';
import { Float32, Int32, Int64, Table, tableToIPC, Uint32, vectorFromArray } from 'apache-arrow';
import { describe, expect, it, test } from 'vitest';
import { AtlasState, KeyIndex } from './atlas-state.svelte.ts';
import { AtlasAssembly, standsOf } from './points.ts';
import { groupsOf, leftOut, percent, readPicked, spreadHeld, stepsOf } from './statistics.ts';

const signal = new AbortController().signal;

test.each([
	['whole numbers get steps of whole numbers', [1890, 1900, 1953], [1890, 1892, 1954], 32],
	['others share their range equally', [0.5, 1, 32.5], [0.5, 1.5, 32.5], 32],
	['one value alone is one step to itself', [1.5, 1.5], [1.5, 1.5, 1.5], 1],
	['no value has no steps', [NaN, Infinity], [undefined, undefined, undefined], 0],
])('a number held in memory: %s', async (_, values, [first, second, last], steps) => {
	const whole = await spreadHeld([...values.keys()], values)('n', null, signal);
	expect([whole.edges[0], whole.edges[1], whole.edges.at(-1)]).toEqual([first, second, last]);
	expect(whole.counts).toHaveLength(steps);
	expect(whole.counts.reduce((n, c) => n + c, 0) + whole.missing).toBe(values.length);
});

test('a selection is counted in the steps of the whole, by row id, and one with no value has shares of nothing', async () => {
	const read = spreadHeld([70, 71, 72, 73], [0, 31, 31, NaN]);
	const whole = await read('n', null, signal);
	const own = await read('n', { rowids: [73, 72], of: 2, like: whole }, signal);
	expect([own.counts.at(-1), own.missing, own.rows]).toEqual([1, 1, 2]);
	// So few are drawn four steps to a bar.
	expect(stepsOf(whole, own).at(-1)).toMatchObject({
		from: 28,
		to: 32,
		selected: 1,
		selectedShare: 1,
	});

	// A few steps stay a bar each.
	const few = await spreadHeld([0, 1, 2], [1, 2, 4])('n', null, signal);
	expect(stepsOf(few, few).map((step) => step.selected)).toEqual([1, 1, 0, 1]);

	const none = await read('n', { rowids: [73], of: 1, like: whole }, signal);
	expect(stepsOf(whole, none).every((step) => step.selectedShare === 0)).toBe(true);
	expect(leftOut(whole, none)).toEqual(['1 selected have no value.']);
});

test('a number tells whether it is of whole ones by its values, not by where its steps fall', async () => {
	const read = async (values: number[]) =>
		await spreadHeld([...values.keys()], values)('n', null, signal);
	const [halves, wholes] = [await read([0, 0.5, 32]), await read([0, 1, 31])];
	expect(halves.edges.every(Number.isInteger) && wholes.edges.every(Number.isInteger)).toBe(true);
	expect([halves.whole, wholes.whole, halves.least, halves.greatest]).toEqual([false, true, 0, 32]);
});

test('groups the selection holds are ranked by it, and the rest and those it holds none of are told together', () => {
	const points = { codes: [0, 0, 1, 2, 3, -4, 3, 5], stands: [1, 1, 1, 1, 1, 1, 0, 1] };
	const picked = { codes: [1, -4, -1, 2, 5], stands: [1, 1, 1, 1, 1] };
	const { rows, rest, none } = groupsOf(points, picked, 2);
	expect(rows.map(({ code, selected }) => [code, selected])).toEqual([
		[-1, 2],
		[1, 1],
	]);
	expect(rows[0]!.selectedShare).toBe(0.4);
	expect([rest.groups, rest.selectedShare, none.groups]).toEqual([2, 0.4, 2]);
	expect(none.allShare).toBeCloseTo(3 / 7);
});

test('a share that is not nothing is never said as 0, nor one that is not all as 100', () => {
	expect([0, 0.004, 0.5, 0.996, 1].map(percent)).toEqual(['0 %', '<1 %', '50 %', '>99 %', '100 %']);
});

test('of a large selection as many rows as are read are asked for, spread over it, with how many there are', async () => {
	const rowids = Array.from({ length: 300_000 }, (_, i) => i);
	const values = rowids.map((i) => (i < 150_000 ? 0 : 1));
	const held = spreadHeld(rowids, values);
	const whole = await held('n', null, signal);
	const asked: number[][] = [];
	const own = await readPicked(
		(column, selected, given) => {
			asked.push([selected!.rowids.length, selected!.of, selected!.rowids[1]!]);
			return held(column, selected, given);
		},
		'n',
		{ rowids, stands: new Float32Array(rowids.length).fill(1) },
		whole,
		signal,
	);
	expect(asked).toEqual([[65_536, 300_000, 4]]);
	expect([own.counts, own.rows, own.cut]).toEqual([[32_768, 32_768], 300_000, ['rows']]);
});

/**
 * A table drawn from its sample, with shares known: 40,000 rows, of which every tenth is of cluster 0 and lies in the
 * first chunk with 6,000 rows of cluster 1; the other three chunks hold clusters 1 to 3. Their number is ten times the
 * cluster and up to nine more. One row in twenty is in the sample.
 */
describe('a map drawn from a sample', () => {
	const [ROWS, CHUNK, EVERY] = [40_000, 10_000, 20];
	const rows = Array.from({ length: ROWS }, (_, i) => ({
		cluster: i < 4_000 ? 0 : i < CHUNK ? 1 : 1 + ((i * 7) % 3),
		// Along the map in the order of the rows, so a chunk is a region of it.
		x: i / CHUNK,
		n: (i < 4_000 ? 0 : i < CHUNK ? 1 : 1 + ((i * 7) % 3)) * 10 + (((i * 7919) % 1009) % 10),
	}));
	const share = <T>(of: readonly T[], is: (row: T) => boolean): number =>
		of.filter(is).length / of.length;

	const answer = (ids: number[], sampled: boolean): Uint8Array => {
		const table = new Table({
			x: vectorFromArray(
				ids.map((i) => rows[i]!.x),
				new Float32(),
			),
			y: vectorFromArray(
				ids.map(() => 0),
				new Float32(),
			),
			'key:id': vectorFromArray(ids, new Int32()),
			rowid: vectorFromArray(ids.map(BigInt), new Int64()),
			cluster: vectorFromArray(
				ids.map((i) => rows[i]!.cluster),
				new Int32(),
			),
			...(sampled
				? {
						fragment: vectorFromArray(
							ids.map(() => 0),
							new Uint32(),
						),
						offset: vectorFromArray(ids, new Uint32()),
					}
				: {}),
		});
		table.schema.metadata.set('count', String(ids.length));
		if (sampled) table.schema.metadata.set('each', String(EVERY));
		return tableToIPC(table, 'stream');
	};
	const store = new ArrowStore();
	const chunks = Array.from({ length: ROWS / CHUNK }, (_, i) => ({
		id: `c${i}`,
		fragment: 0,
		start: i * CHUNK,
		end: (i + 1) * CHUNK,
		rows: CHUNK,
		bytes: 1,
		box: null,
		time: null,
	}));
	const ids = Array.from({ length: ROWS }, (_, i) => i);
	const drawn = () =>
		new AtlasAssembly(
			{ count: ROWS, chunks, box: null, whole: 1, detail: CHUNK, version: '1' },
			{ identity: ['id'], clustered: true, channels: [] },
			store.admit(
				'atlas-sample',
				's',
				's',
				answer(
					ids.filter((i) => i % EVERY === 0),
					true,
				),
			),
		);
	const first = store.admit('atlas-chunk', 'c0', 'c0', answer(ids.slice(0, CHUNK), false));

	/** The share of each cluster in all the points and in those picked, by what the page draws. */
	const shares = (atlas: AtlasState) => {
		const [points, picked] = [atlas.points!, atlas.picked!];
		return groupsOf(
			{ codes: points.cluster!, stands: standsOf(points) },
			{ codes: picked.cluster!, stands: picked.stands },
			9,
		).rows;
	};
	const lasso = (atlas: AtlasState, from: number, to: number): void => {
		const { x } = atlas.points!;
		atlas.setSelectedIndices([...x.keys()].filter((i) => x[i]! >= from && x[i]! < to));
	};

	it('says true shares of all its points and of a selection across a chunk held whole, zoomed in and out', () => {
		const assembly = drawn();
		const atlas = new AtlasState();
		const close = (): void => {
			lasso(atlas, 0.2, 2);
			const truth = rows.slice(0.2 * CHUNK, 2 * CHUNK);
			const found = shares(atlas);
			for (const cluster of [0, 1, 2, 3]) {
				const { allShare, selectedShare } = found.find(({ code }) => code === cluster)!;
				expect(Math.abs(allShare - share(rows, (r) => r.cluster === cluster))).toBeLessThan(0.01);
				expect(Math.abs(selectedShare - share(truth, (r) => r.cluster === cluster))).toBeLessThan(
					0.02,
				);
			}
		};
		atlas.points = assembly.points();
		close();
		assembly.add(chunks[0]!, first);
		atlas.points = assembly.points();
		close();
		const across = shares(atlas).map(({ selectedShare }) => selectedShare);
		assembly.release('c0');
		atlas.points = assembly.points();
		// What was picked is counted as it was, though the map holds its points no more.
		expect(shares(atlas).map(({ selectedShare }) => selectedShare)).toEqual(across);
		close();
	});

	it('says a number’s true spread over a selection of rows held whole and of a sample’s', async () => {
		const assembly = drawn();
		const atlas = new AtlasState();
		assembly.add(chunks[0]!, first);
		atlas.points = assembly.points();
		lasso(atlas, 0.2, 2);
		const read = spreadHeld(
			ids,
			rows.map(({ n }) => n),
		);
		const whole = await read('n', null, signal);
		const own = await readPicked(read, 'n', atlas.picked!, whole, signal);
		const truth = rows.slice(0.2 * CHUNK, 2 * CHUNK);
		for (const step of stepsOf(whole, own))
			expect(
				Math.abs(step.selectedShare - share(truth, ({ n }) => n >= step.from && n < step.to)),
			).toBeLessThan(0.02);
	});

	it('selects what is seen: no place whose points have not arrived, and none of a category hidden until it is shown again', () => {
		const assembly = drawn();
		const atlas = new AtlasState();
		atlas.colouredBy = 'cluster';
		atlas.points = assembly.points();
		atlas.selectCluster(-1, atlas.points.cluster!);
		expect([atlas.selectedIds.size, atlas.picked]).toEqual([0, null]);

		lasso(atlas, 0, 1);
		const all = atlas.selectedIds.size;
		atlas.toggleHidden('cluster', '0');
		expect([all, atlas.selectedIds.size, atlas.picked!.rowids!.length]).toEqual([500, 300, 300]);
		expect(shares(atlas)[0]).toMatchObject({ code: 1, selectedShare: 1 });
		lasso(atlas, 0, 1);
		expect(atlas.selectedIds.size).toBe(300);
		atlas.toggleHidden('cluster', '0');
		expect(atlas.selectedIds.size).toBe(500);
	});

	it('keeps a selection whole as the view moves off it and back, and filters and hides of it by what it was', () => {
		const assembly = drawn();
		const atlas = new AtlasState();
		atlas.colouredBy = 'cluster';
		const show = (from = 0, to = 0): void => {
			const points = assembly.points();
			atlas.points = points;
			const keys = new KeyIndex();
			keys.add(points, 0, points.sample!.count);
			keys.add(points, from, to);
			atlas.resetForSpace(keys, 'table', assembly);
		};
		show(...assembly.add(chunks[0]!, first)!);
		lasso(atlas, 0.1, 0.2);
		const held = (): number[] => {
			const { selectedCount, selectedIds } = atlas;
			const [ids, names] = [atlas.selectedRowids()!, atlas.selectedIdentities()];
			expect(names).toEqual(ids.map((id) => [id]));
			return [selectedCount, ids.length, selectedIds.size];
		};
		expect(held()).toEqual([1000, 1000, 1000]);
		// Its chunk is let go of: of what was picked, the map draws the sample's own alone.
		assembly.release('c0');
		show();
		expect(held()).toEqual([1000, 1000, 50]);
		// A filter is asked of what was picked, drawn or not, and taken away gives back all it left out.
		atlas.setFilterRows((rowid) => rowid < 0.15 * CHUNK);
		expect(held()).toEqual([500, 500, 25]);
		atlas.setFilter([String(0.1 * CHUNK), String(0.1 * CHUNK + 1), '1']);
		expect(held()).toEqual([2, 2, 1]);
		expect(atlas.gestureRowids()).toHaveLength(1000);
		atlas.clearFilter();
		expect(held()).toEqual([1000, 1000, 50]);
		show(...assembly.add(chunks[0]!, first)!);
		expect(held()).toEqual([1000, 1000, 1000]);

		lasso(atlas, 0.38995, 0.40995);
		assembly.release('c0');
		show();
		atlas.toggleHidden('cluster', '-1');
		expect(held()).toEqual([200, 200, 10]);
		atlas.toggleHidden('cluster', '0');
		expect(held()).toEqual([100, 100, 5]);
		atlas.toggleHidden('cluster', '1');
		expect([...held(), atlas.picked]).toEqual([0, 0, 0, null]);
	});
});
