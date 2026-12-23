import { describe, expect, it } from 'vitest';
import {
	validateConfig,
	type Id,
	type LayoutConfig,
	type NodeConfig,
	type SplitConfig,
} from 'horizon-layout';
import type { PanelGates } from '#lib/explore/pane-capabilities.ts';
import {
	PANELS,
	bring,
	closePanel,
	closePanels,
	closedPanels,
	defaultLayout,
	dockBack,
	homeOf,
	inspect,
	maximizePanel,
	openPanel,
	panelGroups,
	popOut,
	readStoredLayout,
	revealPanel,
	shownPanels,
	type Arranged,
	type LayoutFit,
} from './layout.ts';

const registry: ReadonlyMap<Id, true> = new Map(PANELS.map((p) => [p.id, true] as const));

/** Every panel but Similar, which few datasets can feed. */
const OPEN: PanelGates = {
	results: null,
	player: null,
	row: null,
	neighbours: 'no',
	atlas: null,
	graph: null,
	tree: null,
	query: null,
	schema: null,
	reads: null,
};
const NO_VIEWS: PanelGates = { ...OPEN, atlas: 'no', graph: 'no', tree: 'no' };
const fits: Record<string, LayoutFit> = {
	'a page corpus with every view': { kind: 'image', gates: OPEN },
	'a page corpus with none': { kind: 'image', gates: NO_VIEWS },
	'a recording with an atlas': { kind: 'time', gates: { ...NO_VIEWS, atlas: null } },
	'a recording with none': { kind: 'time', gates: NO_VIEWS },
	'a plain table': { kind: 'plain', gates: { ...NO_VIEWS, player: 'no' } },
};

const IMAGE: LayoutFit = { kind: 'image', gates: OPEN };
const PLAIN: LayoutFit = { kind: 'plain', gates: { ...NO_VIEWS, player: 'no' } };

const docked = (layout: LayoutConfig): Arranged => ({ layout, home: null });

/** The arrangement `fit` opens with once something is selected: the inspector on its right. */
const inspected = (fit: LayoutFit = fits['a page corpus with every view']!): LayoutConfig =>
	inspect(docked(defaultLayout(fit)), fit).layout;

/** A row of one-tab-in-front columns, as a layout's root. */
const columns = (groups: Id[][], splitPoints: number[]): SplitConfig =>
	({
		direction: 'horizontal',
		views: groups.map((tabs) => ({ tabs, activeTabIndex: 0 })),
		splitPoints,
	}) as unknown as SplitConfig;

/** Arrangements a person made: the player in a column of its own between the results and the views; and the inspector
 *  over the views, a split in a split, with every panel open. */
const THREE_COLUMNS: LayoutConfig = {
	root: columns([['results'], ['player'], ['atlas', 'graph', 'tree']], [0.32, 0.7]),
};
const STACKED: LayoutConfig = {
	root: {
		direction: 'horizontal',
		views: [
			{ tabs: ['results'], activeTabIndex: 0 },
			{
				direction: 'vertical',
				views: [
					{ tabs: ['player', 'row'], activeTabIndex: 0 },
					{ tabs: ['atlas', 'graph', 'tree'], activeTabIndex: 0 },
				],
				splitPoints: [0.72],
			},
		],
		splitPoints: [0.4],
	},
};

describe('the panel registry and the default layout', () => {
	it('names each panel once, lists each under one heading, and every default is one the library accepts', () => {
		expect(new Set(PANELS.map((p) => p.id)).size).toBe(PANELS.length);
		for (const plain of [false, true])
			expect(panelGroups(plain).flatMap(({ panels }) => panels.map(({ id }) => id))).toEqual(
				PANELS.map((p) => p.id),
			);
		// A split under its minimum pane ratio renders no dock.
		for (const fit of Object.values(fits)) {
			expect(() => validateConfig(defaultLayout(fit), registry)).not.toThrow();
		}
	});

	it('opens the main panel with the views the dataset can feed tabbed beside it, and nothing that waits for a choice', () => {
		expect(defaultLayout(fits['a page corpus with every view']!).root).toEqual(
			columns([['results'], ['atlas', 'graph', 'tree']], [0.5161]),
		);
		expect(defaultLayout(fits['a recording with an atlas']!).root).toEqual(
			columns([['results'], ['atlas']], [0.4]),
		);
		const alone = { tabs: ['results'], activeTabIndex: 0 };
		expect(defaultLayout(fits['a page corpus with none']!).root).toEqual(alone);
	});

	it('opens a dataset nothing describes on its rows beside its schema, its views, forms until they are set up, in the menu', () => {
		expect(defaultLayout({ kind: 'plain', gates: OPEN }).root).toEqual(
			columns([['results'], ['schema']], [0.5]),
		);
	});
});

describe('the inspector', () => {
	it.each([
		[
			'pages',
			'a page corpus with every view',
			[['results'], ['atlas', 'graph', 'tree'], ['player', 'row']],
			[0.32, 0.62],
		],
		[
			'a recording',
			'a recording with an atlas',
			[['results'], ['atlas'], ['player', 'row']],
			[0.224, 0.56],
		],
		['pages with no view', 'a page corpus with none', [['results'], ['player', 'row']], [0.42]],
		['a plain table', 'a plain table', [['results'], ['schema'], ['row']], [0.35, 0.7]],
	] as const)(
		'opens on the right on a selection, its first tab in front, the rest keeping their proportions: %s',
		(_, fit, groups, points) => {
			const layout = inspected(fits[fit]!);
			expect(layout.root).toEqual(columns(groups as unknown as Id[][], [...points]));
			expect(() => validateConfig(layout, registry)).not.toThrow();
		},
	);

	it('tabs Similar behind Player and Row where the items can be compared, and one closed comes back beside them', () => {
		const fit: LayoutFit = { kind: 'image', gates: { ...OPEN, neighbours: null } };
		const { layout } = inspect(docked(defaultLayout(fit)), fit);
		expect(tabsOfGroup(layout, 'player')).toEqual(['player', 'row', 'neighbours']);
		const without = docked(closePanel(layout, 'neighbours'));
		const back = bring(without, 'neighbours', fit).layout;
		expect(tabsOfGroup(back, 'neighbours')).toEqual(['player', 'row', 'neighbours']);
		expect(shownPanels(back)).toContain('neighbours');
	});

	it('opens with Row in front on a dataset whose items have no media, Player a tab beside it', () => {
		const text: LayoutFit = { kind: 'text', gates: NO_VIEWS };
		const layout = inspect(docked(defaultLayout(text)), text).layout;
		expect(layout.root).toEqual({
			...columns([['results'], ['player', 'row']], [0.6]),
			views: [
				{ tabs: ['results'], activeTabIndex: 0 },
				{ tabs: ['player', 'row'], activeTabIndex: 1 },
			],
		});
	});

	it('open, a selection moves nothing: the tab the reader chose stays in front; behind another tab, it comes in front', () => {
		const onRow = docked(revealPanel(inspected(), 'row'));
		expect(inspect(onRow, IMAGE)).toBe(onRow);
		const behind = openPanel(
			closePanels(docked(inspected()), ['player', 'row']).layout,
			'row',
			'atlas',
		);
		const covered = revealPanel(behind, 'atlas');
		expect(shownPanels(inspect(docked(covered), IMAGE).layout)).toEqual(['results', 'row']);
	});

	it('closed, opens where it stood with the tab that was in front, the dividers moved meanwhile kept', () => {
		// The reader's own arrangement: the inspector on the left at a quarter, Row in front.
		const left: LayoutConfig = {
			root: {
				...columns([['player', 'row'], ['results'], ['atlas']], [0.25, 0.7]),
			},
		};
		const closed = closePanels(docked(revealPanel(left, 'row')), ['player', 'row']);
		expect(closed.layout.root).toEqual(columns([['results'], ['atlas']], [0.6]));
		const again = inspect(docked(closed.layout), IMAGE, closed.place).layout;
		expect(again).toEqual(revealPanel(left, 'row'));
		// Asked for by its Player, there too, on Player.
		const { place } = closed;
		expect(bring(docked(closed.layout), 'player', IMAGE, { place }).layout).toEqual(left);

		const moved = { root: columns([['results'], ['atlas']], [0.5]) };
		expect(
			(inspect(docked(moved), IMAGE, closed.place).layout.root as SplitConfig).splitPoints,
		).toEqual([0.25, 0.625]);
	});

	it('closed a tab at a time, stands whole again where its last tab stood', () => {
		const one = closePanels(docked(inspected()), ['player']);
		expect(one.place).toBeNull();
		const both = closePanels(docked(one.layout), ['row']);
		const again = inspect(docked(both.layout), IMAGE, both.place).layout;
		expect(again).toEqual(revealPanel(inspected(), 'row'));
	});

	it('goes to the right where the dock was rearranged since, and fills an empty dock', () => {
		const { place } = closePanels(docked(inspected()), ['player', 'row']);
		const rows: LayoutConfig = {
			root: { ...columns([['results'], ['atlas']], [0.5]), direction: 'vertical' },
		};
		expect(inspect(docked(rows), IMAGE, place).layout.root).toEqual({
			direction: 'horizontal',
			views: [rows.root, { tabs: ['player', 'row'], activeTabIndex: 0 }],
			splitPoints: [0.42],
		});
		const empty = inspect(docked({}), IMAGE).layout;
		expect(empty.root).toEqual({ tabs: ['player', 'row'], activeTabIndex: 0 });
	});

	it('opens under a maximized panel, which stays maximized, and beside panels popped out, which come back to their place', () => {
		const maximized = maximizePanel(defaultLayout(), 'atlas');
		const under = inspect(docked(maximized), IMAGE).layout;
		expect(shownPanels(under)).toEqual(['atlas']);
		expect({ root: under.root }).toEqual(inspected());

		const out = popOut(defaultLayout(), null, 'graph');
		const opened = inspect(out, IMAGE);
		expect(shownPanels(opened.layout)).toEqual(['results', 'atlas', 'player', 'graph']);
		expect(dockBack(opened.layout, opened.home, 'graph')).toEqual(docked(inspected()));
	});

	it('opens on the panel asked for, and a tab closed alone comes back beside the other, also while that is popped out', () => {
		expect(bring(docked(defaultLayout()), 'row', IMAGE).layout).toEqual(
			revealPanel(inspected(), 'row'),
		);
		const alone = closePanel(inspected(), 'player');
		expect(tabsOfGroup(bring(docked(alone), 'player', IMAGE).layout, 'player')).toEqual([
			'row',
			'player',
		]);
		const out = popOut(alone, null, 'row');
		const both = bring(out, 'player', IMAGE);
		expect(shownPanels(both.layout)).toEqual(['results', 'atlas', 'player', 'row']);
		expect(tabsOfGroup(dockBack(both.layout, both.home, 'row').layout, 'row')).toEqual([
			'row',
			'player',
		]);
	});
});

describe('bringing a panel in front', () => {
	it('fronts a tab behind another, restores a maximized other panel, and opens a closed one', () => {
		const base = THREE_COLUMNS;
		expect(shownPanels(revealPanel(base, 'graph'))).toEqual(['results', 'player', 'graph']);
		expect(revealPanel(base, 'results')).toBe(base);

		const maximized = maximizePanel(base, 'tree');
		expect(shownPanels(maximized)).toEqual(['tree']);
		expect(shownPanels(revealPanel(maximized, 'results'))).toEqual(['results', 'player', 'atlas']);

		const closed = closePanel(base, 'graph');
		expect(closedPanels(closed)).toEqual([
			'graph',
			'row',
			'neighbours',
			'query',
			'schema',
			'reads',
		]);
		expect(shownPanels(revealPanel(closed, 'graph'))).toContain('graph');
	});
});

describe('opening a closed view', () => {
	const tabs = (layout: LayoutConfig, id: Id) => tabsOfGroup(layout, id);

	it('opens, the first of them, beside the main panel and never over it: a column of its own, the inspector keeping its width', () => {
		const alone = docked({ root: { tabs: ['results'], activeTabIndex: 0 } });
		expect(bring(alone, 'graph', PLAIN, { beside: 'results' }).layout.root).toEqual(
			columns([['results'], ['graph']], [0.5]),
		);
		const beside = bring(inspect(alone, PLAIN), 'graph', PLAIN).layout;
		expect(beside.root).toEqual(columns([['results'], ['graph'], ['row']], [0.3, 0.6]));
	});

	it('leaves every pane its minimum when the main panel it shares with is narrow', () => {
		const narrow = docked({ root: columns([['results'], ['row']], [0.12]) });
		const layout = bring(narrow, 'atlas', PLAIN).layout;
		expect(tabs(layout, 'atlas')).toEqual(['atlas']);
		expect(() => validateConfig(layout, registry)).not.toThrow();
	});

	it('joins the views already open, or the group whose control asked for it', () => {
		const without = docked(closePanel(inspected(), 'tree'));
		const from = (beside?: Id) => tabs(bring(without, 'tree', IMAGE, { beside }).layout, 'tree');
		expect(from()).toEqual(['atlas', 'graph', 'tree']);
		expect(from('row')).toEqual(['player', 'row', 'tree']);
		expect(from('results')).toEqual(['results', 'tree']);
	});
});

describe('maximizing a panel', () => {
	it('maximizes an open panel where it is, and opens a closed one before maximizing it', () => {
		const base = inspected(fits['a page corpus with none']);
		const open = maximizePanel(base, 'player');
		expect(open.maximizedView).toBe('player');
		expect(open.root).toEqual(base.root);

		const closed = maximizePanel(base, 'graph');
		expect(shownPanels(closed)).toEqual(['graph']);
		expect(closedPanels(closed)).not.toContain('graph');
		expect(() => validateConfig(closed, registry)).not.toThrow();
	});
});

describe('closing and opening a panel', () => {
	it('closes a panel out of its split and opens it again beside the panel whose control was used', () => {
		const closed = closePanel(STACKED, 'player');
		expect(closed.root).toEqual({
			direction: 'horizontal',
			views: [
				{ tabs: ['results'], activeTabIndex: 0 },
				{
					direction: 'vertical',
					views: [
						{ tabs: ['row'], activeTabIndex: 0 },
						{ tabs: ['atlas', 'graph', 'tree'], activeTabIndex: 0 },
					],
					splitPoints: [0.72],
				},
			],
			splitPoints: [0.4],
		});
		const without = closePanel(closed, 'row');
		expect(without.root).toEqual(columns([['results'], ['atlas', 'graph', 'tree']], [0.4]));
		expect(closedPanels(without)).toEqual([
			'player',
			'row',
			'neighbours',
			'query',
			'schema',
			'reads',
		]);

		const reopened = openPanel(without, 'player', 'results');
		expect(reopened.root).toMatchObject({
			views: [
				{ tabs: ['results', 'player'], activeTabIndex: 1 },
				{ tabs: ['atlas', 'graph', 'tree'] },
			],
		});
		expect(() => validateConfig(reopened, registry)).not.toThrow();
	});

	it('counts a popped-out panel as open, and closing it drops the window', () => {
		const out = popOut(defaultLayout(), null, 'atlas').layout;
		expect(out.popouts).toEqual(['atlas']);
		expect(closedPanels(out)).not.toContain('atlas');
		expect(closePanel(out, 'atlas').popouts).toBeUndefined();
	});
});

describe('a popped-out panel coming back', () => {
	it.each([
		['the inspector on the right', inspected()],
		['the inspector over the views', STACKED],
	] as const)(
		'any panels out, in any order, come back in any order to the arrangement they left, which is also what is stored meanwhile: %s',
		(_, before) => {
			const ids = PANELS.map((p) => p.id).filter((id) => !closedPanels(before).includes(id));
			for (const set of subsets(ids))
				for (const out of orders(set))
					for (const back of backs(out)) {
						const name = `out ${out.join(', ')}; back ${back.join(', ')}`;
						let state: { layout: LayoutConfig; home: LayoutConfig | null } = {
							layout: before,
							home: null,
						};
						for (const id of out) state = popOut(state.layout, state.home, id);
						for (const id of back) {
							// A reload now opens what is stored: every panel docked where it stood.
							const stored = JSON.parse(JSON.stringify(homeOf(state.layout, state.home)));
							expect(readStoredLayout(stored), `${name}: stored before ${id} is back`).toEqual({
								status: 'ok',
								layout: before,
							});
							state = dockBack(state.layout, state.home, id);
						}
						expect(state, name).toEqual({ layout: before, home: null });
					}
		},
	);

	it('keeps a divider moved while two panels are out, and gives the panels back their shares', () => {
		// Player and Graph out of a page corpus's three columns: Results and the views share what is left.
		let state: { layout: LayoutConfig; home: LayoutConfig | null } = popOut(
			THREE_COLUMNS,
			null,
			'player',
		);
		state = popOut(state.layout, state.home, 'graph');
		expect((state.layout.root as SplitConfig).splitPoints).toEqual([0.5161]);
		const moved = {
			...state.layout,
			root: { ...(state.layout.root as SplitConfig), splitPoints: [0.4] },
		};
		state = dockBack(moved as LayoutConfig, state.home, 'player');
		// Results and the views 4 to 6 of the room they had, 0.62; the Player its 0.38 between them.
		expect((state.layout.root as SplitConfig).splitPoints).toEqual([0.248, 0.628]);
		state = dockBack(state.layout, state.home, 'graph');
		expect(state).toEqual({
			layout: {
				root: {
					direction: 'horizontal',
					views: [['results'], ['player'], ['atlas', 'graph', 'tree']].map((tabs) => ({
						tabs,
						activeTabIndex: 0,
					})),
					splitPoints: [0.248, 0.628],
				},
			},
			home: null,
		});
	});

	it('leaves every pane its minimum when the others were narrowed while it was out', () => {
		const out = popOut(THREE_COLUMNS, null, 'player');
		const narrowed = {
			...out.layout,
			root: { ...(out.layout.root as SplitConfig), splitPoints: [0.1] },
		};
		const back = dockBack(narrowed as LayoutConfig, out.home, 'player').layout;
		// Its own column again, between the two, the results kept at the least the library allows.
		expect(back.root).toEqual({
			direction: 'horizontal',
			views: [['results'], ['player'], ['atlas', 'graph', 'tree']].map((tabs) => ({
				tabs,
				activeTabIndex: 0,
			})),
			splitPoints: [0.1001, 0.4656],
		});
		expect(() => validateConfig(back, registry)).not.toThrow();
	});

	it('comes back where it stood when a panel beside it was closed while it was out', () => {
		const out = popOut(THREE_COLUMNS, null, 'player');
		const back = dockBack(closePanel(out.layout, 'results'), out.home, 'player');
		expect(back.layout.root).toEqual({
			direction: 'horizontal',
			views: [['player'], ['atlas', 'graph', 'tree']].map((tabs) => ({ tabs, activeTabIndex: 0 })),
			splitPoints: [0.5588],
		});
	});

	it.each([
		[
			'the player, Graph moved to the results: its own column, between the two',
			'player',
			(shown: LayoutConfig) => openPanel(closePanel(shown, 'graph'), 'graph', 'results'),
			[
				{ tabs: ['results', 'graph'], activeTabIndex: 1 },
				{ tabs: ['player'], activeTabIndex: 0 },
				{ tabs: ['atlas', 'tree'], activeTabIndex: 0 },
			],
		],
		[
			'the atlas, Graph moved to the results: beside Tree, in front',
			'atlas',
			(shown: LayoutConfig) => openPanel(closePanel(shown, 'graph'), 'graph', 'results'),
			[
				{ tabs: ['results', 'graph'], activeTabIndex: 1 },
				{ tabs: ['player'], activeTabIndex: 0 },
				{ tabs: ['atlas', 'tree'], activeTabIndex: 0 },
			],
		],
		[
			'the player, Graph opened beside the results: its own column, between the two',
			'player',
			(shown: LayoutConfig) => openPanel(shown, 'graph', 'results'),
			[
				{ tabs: ['results', 'graph'], activeTabIndex: 1 },
				{ tabs: ['player'], activeTabIndex: 0 },
				{ tabs: ['atlas', 'tree'], activeTabIndex: 0 },
			],
			closePanel(THREE_COLUMNS, 'graph'),
		],
	] as const)(
		'keeps its place when a tab was moved or opened in another group while it was out: %s',
		(_, id, edit, views, before = THREE_COLUMNS) => {
			const out = popOut(before, null, id);
			expect(dockBack(edit(out.layout), out.home, id).layout.root).toEqual({
				direction: 'horizontal',
				views,
				splitPoints: [0.32, 0.7],
			});
		},
	);

	it('joins the group holding most of the tabs it stood with when the splits themselves changed', () => {
		// Atlas out of [atlas, graph, tree, player]; then the columns made rows, Graph moved in with the results.
		const before = openPanel(closePanel(THREE_COLUMNS, 'player'), 'player', 'tree');
		const out = popOut(before, null, 'atlas');
		const root: NodeConfig = {
			direction: 'vertical',
			views: [
				{ tabs: ['results', 'graph'], activeTabIndex: 1 },
				{ tabs: ['tree', 'player'], activeTabIndex: 0 },
			],
			splitPoints: [0.5],
		};
		const back = dockBack({ ...out.layout, root }, out.home, 'atlas');
		expect(tabsOfGroup(back.layout, 'atlas')).toEqual(['tree', 'player', 'atlas']);
	});

	it('comes back behind the tabs it stood beside when the dock was rearranged otherwise while it was out', () => {
		// The Tree out, then the Results closed and opened again as a tab beside the views: no edit home can take.
		const out = popOut(THREE_COLUMNS, null, 'tree');
		const moved = openPanel(closePanel(out.layout, 'results'), 'results', 'atlas');
		const back = dockBack(moved, out.home, 'tree');
		expect(tabsOfGroup(back.layout, 'atlas')).toEqual(['atlas', 'graph', 'results', 'tree']);
		expect(() => validateConfig(back.layout, registry)).not.toThrow();
	});

	it('maximizes no popped-out panel, which a maximized view may not be', () => {
		const out = popOut(THREE_COLUMNS, null, 'graph').layout;
		expect(() => validateConfig(maximizePanel(out, 'graph'), registry)).not.toThrow();
	});
});

/** Every order of `xs`. */
function orders<T>(xs: readonly T[]): T[][] {
	return xs.length === 0
		? [[]]
		: xs.flatMap((x, i) =>
				orders([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]),
			);
}

/** The orders the panels that went out in the order `out` come back in: every one of up to four panels; of five and six,
 *  whose pairs of orders are 610,000, the same order, its reverse and one that is neither. */
const backs = <T>(out: readonly T[]): T[][] =>
	out.length <= 4
		? orders(out)
		: [[...out], out.toReversed(), [...out.slice(2), ...out.slice(0, 2)]];

/** Every non-empty subset of `xs`. */
function subsets<T>(xs: readonly T[]): T[][] {
	return xs
		.reduce<T[][]>((all, x) => [...all, ...all.map((some) => [...some, x])], [[]])
		.filter((some) => some.length > 0);
}

/** The tabs of the group holding `id`, in order. */
function tabsOfGroup(config: LayoutConfig, id: Id): Id[] {
	const walk = (node: NodeConfig): Id[] | undefined =>
		'splitPoints' in node
			? node.views.map(walk).find((tabs) => tabs !== undefined)
			: node.tabs.includes(id)
				? [...node.tabs]
				: undefined;
	return config.root === undefined ? [] : (walk(config.root) ?? []);
}

describe('reading a stored layout', () => {
	it('accepts a layout of known panels and calls anything else unreadable', () => {
		expect(readStoredLayout(JSON.parse(JSON.stringify(defaultLayout())))).toEqual({
			status: 'ok',
			layout: defaultLayout(),
		});
		expect(readStoredLayout({ root: { tabs: ['gone'], activeTabIndex: 0 } }).status).toBe(
			'unreadable',
		);
		expect(readStoredLayout({ root: { tabs: [] } }).status).toBe('unreadable');
		expect(readStoredLayout('not a layout').status).toBe('unreadable');
	});

	it('docks the panels a stored layout had popped out, since no window survives a reload', () => {
		expect(readStoredLayout({ popouts: ['atlas', 'results'] })).toEqual({
			status: 'ok',
			layout: { root: { tabs: ['atlas', 'results'], activeTabIndex: 1 } },
		});
	});
});
