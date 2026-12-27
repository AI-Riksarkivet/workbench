import * as fc from 'fast-check';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { SETUP_PARAMS, Setups } from '#lib/plain/setup.ts';
import { PANELS } from './layout.ts';
import { readDockLink, unusedOf, writeDockLink, type DockLink } from './link.ts';

/** The gate's inputs are the same on every run. */
const RUNS = { seed: 20_261_220, numRuns: 300 };

const IDS = PANELS.map((panel) => panel.id);
/** A value a person may give: any well-formed text. */
const words = (maxLength: number) => fc.string({ unit: 'binary', minLength: 1, maxLength });
const column = words(12);
/** A column a filter may name: Lance lets no name hold a period. */
const columnName = column.filter((name) => !name.includes('.'));
const optional = { requiredKeys: [] as never[] };
const atlas = fc.oneof(
	fc
		.record({ x: column, y: column, color: column, label: column }, { requiredKeys: ['x', 'y'] })
		.map((s) => ({ place: 'columns' as const, ...s })),
	fc
		.record({ vector: column, color: column, label: column }, { requiredKeys: ['vector'] })
		.map((s) => ({ place: 'vector' as const, ...s })),
);
const graph = fc.record(
	{
		shape: fc.constantFrom('edges' as const, 'self' as const),
		source: column,
		target: column,
		relation: column,
		weight: column,
		label: column,
		group: column,
	},
	{ requiredKeys: ['shape', 'source', 'target'] },
);
const tree = fc.oneof(
	fc
		.record(
			{ node: column, parent: column, label: column, size: column },
			{ requiredKeys: ['node', 'parent'] },
		)
		.map((s) => ({ shape: 'parent' as const, ...s })),
	fc
		.record(
			{ node: column, separator: words(4), size: column },
			{ requiredKeys: ['node', 'separator'] },
		)
		.map((s) => ({ shape: 'path' as const, ...s })),
);
const publishId = fc.uuid().map((id) => id.replaceAll('-', ''));
/** Every view a page can be in, as the page holds it: a moment of a document only without a row, a pictures'
 *  placement only while they are drawn. */
const views: fc.Arbitrary<DockLink> = fc
	.record({
		q: fc.option(words(20), { nil: null }),
		mode: fc.option(words(8), { nil: null }),
		row: fc.option(
			fc.array(fc.string({ unit: 'binary', maxLength: 12 }), { minLength: 1, maxLength: 3 }),
			{
				nil: null,
			},
		),
		doc: fc.option(words(20), { nil: null }),
		t: fc.option(
			fc.integer({ min: 0, max: 1_000_000_000 }).map((cents) => cents / 100),
			{ nil: null },
		),
		entity: fc.option(fc.string({ unit: 'binary', minLength: 1, maxLength: 40 }), { nil: null }),
		thumbs: fc.boolean(),
		placement: fc.constantFrom('grid' as const, 'points' as const),
		labels: fc.uniqueArray(publishId, { maxLength: 2 }),
		labelsProblem: fc.constant(null),
		panels: fc.uniqueArray(fc.constantFrom(...IDS)),
		max: fc.option(fc.constantFrom(...IDS), { nil: null }),
		setups: fc.record({ atlas, graph, tree }, optional),
		node: fc.option(
			fc.record({
				of: fc.constantFrom('graph' as const, 'tree' as const),
				id: fc.string({ unit: 'binary', maxLength: 40 }),
			}),
			{ nil: null },
		),
		filters: fc.array(
			fc.oneof(
				fc.record({ column: columnName, op: fc.constant('is_null' as const) }),
				fc.record({
					column: columnName,
					op: fc.constantFrom('eq' as const, 'contains' as const, 'gte' as const),
					value: fc.string({ unit: 'binary', maxLength: 20 }),
				}),
			),
			{ maxLength: 3 },
		),
		only: fc.boolean(),
		setupProblem: fc.constant(null),
		filtersProblem: fc.constant(null),
		entityProblem: fc.constant(null),
	})
	.map((view) => ({
		...view,
		doc: view.row === null ? view.doc : null,
		placement: view.thumbs ? view.placement : 'grid',
	}));

/** Each panel's set-up parameters, by the panel. */
const SETUP_OF = {
	atlas: ['ax', 'ay', 'av', 'ac', 'al'],
	graph: ['gs', 'gf', 'gt', 'gr', 'gw', 'gl', 'gg'],
	tree: ['ts', 'tn', 'tp', 'tsep', 'tl', 'tz'],
} as const;
/** Any address a person could type or paste: the link's own parameters and others, each any value, any number of times. */
const addresses = fc
	.array(
		fc.tuple(
			fc.oneof(
				fc.constantFrom(
					'q',
					'mode',
					'topic',
					'row',
					'doc',
					't',
					'entity',
					'thumbs',
					'at',
					'labels',
					'panel',
					'max',
					'node',
					'nodeof',
					'where',
					'only',
				),
				fc.constantFrom(...SETUP_PARAMS),
				fc.string({ maxLength: 6 }),
			),
			fc.oneof(
				fc.string({ unit: 'binary', maxLength: 30 }),
				fc.constantFrom(...IDS, 'graph', 'tree', '1', 'points', 'NaN', '-4', '1e400'),
			),
		),
		{ maxLength: 16 },
	)
	.map((pairs) => new URLSearchParams(pairs));

const EMPTY: DockLink = {
	q: null,
	mode: null,
	row: null,
	doc: null,
	t: null,
	entity: null,
	panels: [],
	max: null,
	setups: {},
	node: null,
	filters: [],
	only: false,
	thumbs: false,
	placement: 'grid',
	labels: [],
	labelsProblem: null,
	setupProblem: null,
	filtersProblem: null,
	entityProblem: null,
};

describe('a dataset page’s link', () => {
	it('reads back what it wrote, and keeps the page’s own parameters in their place', () => {
		const link: DockLink = {
			q: 'harbour master',
			mode: 'fts',
			row: ['letter/001', '2'],
			doc: null,
			t: 12.5,
			entity: 'Skeppare: å/1',
			panels: ['results', 'graph'],
			max: 'graph',
			setups: {
				atlas: { place: 'columns', x: 'east, km', y: 'north', color: 'kind' },
				graph: { shape: 'self', source: 'id', target: 'parent' },
				tree: { shape: 'path', node: 'path', separator: ' > ' },
			},
			node: { of: 'tree', id: 'a > b' },
			filters: [
				{ column: 'price', op: 'lt', value: '1.50' },
				{ column: 'kind', op: 'not_null' },
			],
			only: true,
			thumbs: true,
			placement: 'points',
			labels: ['019b000000017000800000000000000a'],
			labelsProblem: null,
			setupProblem: null,
			filtersProblem: null,
			entityProblem: null,
		};
		const written = writeDockLink(new URLSearchParams('project=acme&q=old&table=chunks'), link);
		expect([...written.keys()].slice(0, 2)).toEqual(['project', 'table']);
		expect(written.getAll('row')).toEqual(['letter/001', '2']);
		expect(written.toString()).toContain('panel=results&panel=graph');
		expect(written.toString()).toContain('thumbs=1&at=points');
		expect(written.getAll('where')).toEqual(['price.lt.1.50', 'kind.not_null']);
		expect(readDockLink(written)).toEqual(link);
	});

	it('writes nothing of an empty view, and names a moment of a document by `doc` only without a row', () => {
		expect(writeDockLink(new URLSearchParams('project=acme'), EMPTY).toString()).toBe(
			'project=acme',
		);
		const moment = writeDockLink(new URLSearchParams(), { ...EMPTY, doc: 'letter-001', t: 12 });
		expect(moment.toString()).toBe('doc=letter-001&t=12');
	});

	it('leaves out labels it cannot read the name of, or past the two shown at once, and says why', () => {
		const read = (...ids: string[]) =>
			readDockLink(new URLSearchParams(ids.map((id) => ['labels', id])));
		const misnamed = read('one', 'lake~annotations$acme$two', 'three');
		expect(misnamed.labels).toEqual(['one', 'three']);
		expect(unusedOf(misnamed)).toMatch(/^This link’s labels were not shown: .*not named in a way/);
		const many = read('one', 'two', 'two', 'three');
		expect(many.labels).toEqual(['one', 'two']);
		expect(unusedOf(many)).toContain('3 publishes are named, and 2 can be shown at once');
	});

	it('leaves out a set-up it cannot read, or one too long for a link, and says why', () => {
		const unreadable = readDockLink(new URLSearchParams('ax=east&ac=kind&gs=sideways&gf=a&gt=b'));
		expect(unreadable.setups).toEqual({});
		expect(unreadable.setupProblem).toMatch(/atlas set-up is not one.*graph set-up is not one/);
		const long = readDockLink(
			new URLSearchParams({
				av: 'v'.repeat(250),
				al: 'l'.repeat(250),
				ac: 'c'.repeat(250),
				gf: 'f'.repeat(250),
				gt: 't'.repeat(250),
				gl: 'x'.repeat(250),
				gg: 'g'.repeat(250),
				tn: 'n'.repeat(250),
				tz: 'z'.repeat(250),
			}),
		);
		expect([long.setups, long.setupProblem]).toEqual([
			{},
			'its set-up is longer than 2048 characters, so it was not used',
		]);
	});

	it('drops what it cannot use: an unknown panel, a bad time', () => {
		const link = readDockLink(
			new URLSearchParams('panel=atlas&panel=nope&panel=atlas&max=nope&t=soon'),
		);
		expect(link).toEqual({ ...EMPTY, panels: ['atlas'] });
	});

	it('reads the node of a graph a link names by its key alone, as links did, and says why one no graph could hold is not used', () => {
		const old = readDockLink(new URLSearchParams('entity=a000000000000001'));
		expect([old.entity, unusedOf(old)]).toEqual(['a000000000000001', null]);

		const long = readDockLink(new URLSearchParams({ entity: 'e'.repeat(1025) }));
		expect([long.entity, unusedOf(long)]).toEqual([
			null,
			'This link’s node of the graph was not selected: its id is longer than 1024 characters.',
		]);
	});

	it('reads every view back from the address it wrote', async () => {
		await fc.assert(
			fc.property(views, (view) => {
				const address = writeDockLink(new URLSearchParams('project=acme'), view).toString();
				expect(readDockLink(new URLSearchParams(address))).toEqual(view);
			}),
			RUNS,
		);
	});

	it('reads any address as a view it can use, leaving out what it cannot read and saying so for a set-up', async () => {
		await fc.assert(
			fc.property(addresses, (params) => {
				const link = readDockLink(params);
				expect(new Set(link.panels).size).toBe(link.panels.length);
				expect(
					[...link.panels, ...(link.max === null ? [] : [link.max])].every((id) =>
						IDS.includes(id),
					),
				).toBe(true);
				if ((params.get('entity') ?? '') !== '' && link.entity === null)
					expect(link.entityProblem).toEqual(expect.any(String));
				expect(link.t ?? 0).toBeGreaterThanOrEqual(0);
				expect(Number.isFinite(link.t ?? 0)).toBe(true);
				expect([link.q, link.mode, link.doc].every((value) => value !== '')).toBe(true);
				expect(v.safeParse(Setups, link.setups).success).toBe(true);
				for (const [panel, names] of Object.entries(SETUP_OF)) {
					// An empty value names no column: a set-up of empty values alone is no set-up.
					const given = names.some((name) => (params.get(name) ?? '') !== '');
					const kept = link.setups[panel as keyof typeof SETUP_OF] !== undefined;
					if (given && !kept) expect(link.setupProblem).toEqual(expect.any(String));
				}
				if ((params.has('where') && link.filters.length === 0) || params.get('topic'))
					expect(link.filtersProblem).toEqual(expect.any(String));
			}),
			RUNS,
		);
	});
});
