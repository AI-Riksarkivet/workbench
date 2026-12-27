import { describe, expect, it } from 'vitest';
import {
	closePanel,
	dockBack,
	maximizePanel,
	popOut,
	revealPanel,
	shownPanels,
	type LayoutConfig,
	type NodeConfig,
	type SplitConfig,
} from '@ui-kit/core/dock/layout';
import { validateConfig, type Id } from 'horizon-layout';
import type { PanelGates } from '#lib/explore/pane-capabilities.ts';
import {
	PANELS,
	bring,
	closePanels,
	defaultLayout,
	docked,
	inspect,
	panelGroups,
	putAway,
	rearranged,
	storedOf,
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
/** Row behind the Atlas, in its group. */
const COVERED: LayoutConfig = { root: columns([['results'], ['atlas', 'row']], [0.4]) };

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

	it('opens with Row in front on a dataset whose items have no media, Player a tab beside it, and in front while labels are shown on them', () => {
		const text: LayoutFit = { kind: 'text', gates: NO_VIEWS };
		const layout = inspect(docked(defaultLayout(text)), text).layout;
		expect(layout.root).toEqual({
			...columns([['results'], ['player', 'row']], [0.6]),
			views: [
				{ tabs: ['results'], activeTabIndex: 0 },
				{ tabs: ['player', 'row'], activeTabIndex: 1 },
			],
		});
		const labelled = inspect(docked(defaultLayout(text)), { ...text, labelled: true }).layout;
		expect(shownPanels(labelled)).toEqual(['results', 'player']);
	});

	it('open, a selection moves nothing: the tab the reader chose stays in front; behind another tab, it comes in front', () => {
		const onRow = docked(revealPanel(inspected(), 'row'));
		expect(inspect(onRow, IMAGE)).toBe(onRow);
		expect(shownPanels(inspect(docked(COVERED), IMAGE).layout)).toEqual(['results', 'row']);
	});

	it('closed, opens where it stood with the tab that was in front, the dividers moved meanwhile kept', () => {
		// The reader's own arrangement: the inspector on the left at a quarter, Row in front.
		const left: LayoutConfig = {
			root: {
				...columns([['player', 'row'], ['results'], ['atlas']], [0.25, 0.7]),
			},
		};
		const closed = closePanels(docked(revealPanel(left, 'row')), ['player', 'row'], IMAGE);
		expect(closed.layout.root).toEqual(columns([['results'], ['atlas']], [0.6]));
		// Closed by the reader, it is not in what is stored.
		expect(storedOf(closed)).toEqual(closed.layout);
		expect(inspect(closed, IMAGE)).toEqual(docked(revealPanel(left, 'row')));
		// Asked for by its Player, there too, on Player.
		expect(bring(closed, 'player', IMAGE)).toEqual(docked(left));

		const moved = { ...closed, layout: { root: columns([['results'], ['atlas']], [0.5]) } };
		expect((inspect(moved, IMAGE).layout.root as SplitConfig).splitPoints).toEqual([0.25, 0.625]);
	});

	it('closed a tab at a time, stands whole again where its last tab stood', () => {
		const one = closePanels(docked(inspected()), ['player'], IMAGE);
		expect(one.place).toBeNull();
		const both = closePanels(one, ['row'], IMAGE);
		expect(inspect(both, IMAGE).layout).toEqual(revealPanel(inspected(), 'row'));
	});

	it('goes to the right where the dock was rearranged since, and fills an empty dock', () => {
		const closed = closePanels(docked(inspected()), ['player', 'row'], IMAGE);
		const rows: LayoutConfig = {
			root: { ...columns([['results'], ['atlas']], [0.5]), direction: 'vertical' },
		};
		const onTheRight = {
			direction: 'horizontal',
			views: [rows.root, { tabs: ['player', 'row'], activeTabIndex: 0 }],
			splitPoints: [0.42],
		};
		expect(inspect({ ...closed, layout: rows }, IMAGE).layout.root).toEqual(onTheRight);
		// Put away while nothing is selected, there too, and what is stored is what the reader made of the rest.
		const away = { ...putAway(docked(THREE_COLUMNS)), layout: rows };
		expect(storedOf(away)).toEqual(rows);
		expect(inspect(away, IMAGE)).toEqual(docked({ root: onTheRight } as unknown as LayoutConfig));
		const empty = inspect(docked({}), IMAGE).layout;
		expect(empty.root).toEqual({ tabs: ['player', 'row'], activeTabIndex: 0 });
	});

	it('opens under a maximized panel, which stays maximized, and beside panels popped out, which come back to their place', () => {
		const maximized = maximizePanel(defaultLayout(), 'atlas');
		const under = inspect(docked(maximized), IMAGE).layout;
		expect(shownPanels(under)).toEqual(['atlas']);
		expect({ root: under.root }).toEqual(inspected());

		const out = popOut(docked(defaultLayout()), 'graph');
		const opened = inspect(out, IMAGE);
		expect(shownPanels(opened.layout)).toEqual(['results', 'atlas', 'player', 'graph']);
		expect(dockBack(opened, 'graph')).toEqual(docked(inspected()));
	});

	it.each([
		['on the right', inspected()],
		['Player alone, the reader having closed the other tabs, between two columns', THREE_COLUMNS],
		['over the views', STACKED],
		[
			'in front of a view, in its group',
			{ root: columns([['results'], ['player', 'atlas']], [0.4]) },
		],
	] as const)(
		'put away while nothing is selected, it leaves its room to the others, is stored as it stood, and stands there again on the next selection: %s',
		(_, before) => {
			const away = putAway(docked(before));
			expect([...shownPanels(away.layout)].toSorted()).toEqual(['atlas', 'results']);
			expect(() => validateConfig(away.layout, registry)).not.toThrow();
			expect(storedOf(away)).toEqual(before);
			expect(inspect(away, IMAGE)).toEqual(docked(before));
		},
	);

	it('put away, it takes along what the reader moves meanwhile, and opens on the tab asked for, one closed before beside the others', () => {
		const away = putAway(docked(THREE_COLUMNS));
		const moved = {
			...away,
			layout: { root: { ...(away.layout.root as SplitConfig), splitPoints: [0.4] } },
		} as Arranged;
		// Results and the views 4 to 6 of the room they had, 0.62; the Player its 0.38 between them.
		expect((storedOf(moved).root as SplitConfig).splitPoints).toEqual([0.248, 0.628]);
		expect(inspect(moved, IMAGE)).toEqual(docked(storedOf(moved)));
		const onRow = bring(away, 'row', IMAGE);
		expect(onRow.place).toBeNull();
		expect(onRow.layout.root).toEqual({
			...(THREE_COLUMNS.root as SplitConfig),
			views: [
				{ tabs: ['results'], activeTabIndex: 0 },
				{ tabs: ['player', 'row'], activeTabIndex: 1 },
				{ tabs: ['atlas', 'graph', 'tree'], activeTabIndex: 0 },
			],
		});
	});

	it('is not put away where another tab covers it, where the dock holds nothing else, or in a window of its own', () => {
		const alone = { root: { tabs: ['player', 'row'], activeTabIndex: 0 } } as LayoutConfig;
		const window = popOut(docked(THREE_COLUMNS), 'player');
		for (const at of [docked(COVERED), docked(alone), window]) expect(putAway(at)).toBe(at);

		// With Player in a window, Row beside it would stand empty in the dock: that is put away alone.
		const out = popOut(docked(inspected()), 'player');
		const away = putAway(out);
		expect(shownPanels(away.layout)).toEqual(['results', 'atlas', 'player']);
		expect(storedOf(away)).toEqual(inspected());
		expect(inspect(away, IMAGE)).toEqual(out);
		expect(bring(away, 'row', IMAGE)).toMatchObject({ layout: out.layout, place: null });
	});

	it('put away, a maximized inspector gives the arrangement back, is stored maximized, and is so again on the next selection', () => {
		const stood = maximizePanel(inspected(), 'player');
		const away = putAway(docked(stood));
		expect(away.layout).toEqual(putAway(docked(inspected())).layout);
		expect(storedOf(away)).toEqual(stood);
		expect(inspect(away, IMAGE)).toEqual(docked(stood));
		// Asked for by its name, a panel opens where it stood, in the dock.
		expect(bring(away, 'row', IMAGE).layout).toEqual(revealPanel(inspected(), 'row'));

		const atlas = { ...away, layout: maximizePanel(away.layout, 'atlas') };
		expect(storedOf(atlas).maximizedView).toBe('atlas');
		expect(shownPanels(inspect(atlas, IMAGE).layout)).toEqual(['atlas']);
	});

	it('put away under another maximized panel, it leaves that as it is, and brings none of it back once that is docked again', () => {
		const away = putAway(docked(maximizePanel(inspected(), 'atlas')));
		expect(shownPanels(away.layout)).toEqual(['atlas']);
		expect({ root: away.layout.root }).toEqual(putAway(docked(inspected())).layout);
		const restored = { ...away, layout: { root: away.layout.root } } as Arranged;
		expect(storedOf(restored)).toEqual(inspected());
		expect(inspect(restored, IMAGE)).toEqual(docked(inspected()));
	});

	it('opened by itself is no change of an arrangement saved without it, whichever of its tabs is in front; moved by the reader it is, as is any change of one saved with it', () => {
		const saved: LayoutConfig = { root: columns([['results'], ['atlas']], [0.6217]) };
		const opened = inspect(docked(saved), IMAGE);
		const onRow = { ...opened, layout: revealPanel(opened.layout, 'row') };
		const closed = closePanels(opened, ['player', 'row'], IMAGE);
		// The two columns' divider came back a ten thousandth further: the points are rounded each time.
		expect((closed.layout.root as SplitConfig).splitPoints).toEqual([0.6218]);
		for (const at of [
			opened,
			onRow,
			putAway(onRow),
			closePanels(opened, ['player'], IMAGE),
			closed,
		])
			expect(rearranged(saved, storedOf(at), 'image')).toBe(false);

		const { root } = opened.layout as { root: SplitConfig };
		const wider = { root: { ...root, splitPoints: [root.splitPoints[0]!, 0.55] } } as LayoutConfig;
		expect(rearranged(saved, wider, 'image')).toBe(true);
		expect(rearranged(saved, maximizePanel(opened.layout, 'player'), 'image')).toBe(true);
		expect(rearranged(opened.layout, onRow.layout, 'image')).toBe(true);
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
		const out = popOut(docked(alone), 'row');
		const both = bring(out, 'player', IMAGE);
		expect(shownPanels(both.layout)).toEqual(['results', 'atlas', 'player', 'row']);
		expect(tabsOfGroup(dockBack(both, 'row').layout, 'row')).toEqual(['row', 'player']);
	});
});

describe('opening a closed view', () => {
	const tabs = (layout: LayoutConfig, id: Id) => tabsOfGroup(layout, id);

	it('opens, the first of them, beside the main panel and never over it: a column of its own, the inspector keeping its width', () => {
		const alone = docked({ root: { tabs: ['results'], activeTabIndex: 0 } });
		expect(bring(alone, 'graph', PLAIN, 'results').layout.root).toEqual(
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
		const from = (beside?: Id) => tabs(bring(without, 'tree', IMAGE, beside).layout, 'tree');
		expect(from()).toEqual(['atlas', 'graph', 'tree']);
		expect(from('row')).toEqual(['player', 'row', 'tree']);
		// A link's Atlas, which could not be fed for a while, is first again.
		const lost = docked(closePanel(inspected(), 'atlas'));
		expect(tabs(bring(lost, 'atlas', IMAGE).layout, 'atlas')).toEqual(['atlas', 'graph', 'tree']);
		expect(from('results')).toEqual(['results', 'tree']);
	});
});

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
