/**
 * The dataset dock's panels and their arrangement: which there are, what a first visit opens with, and the edits that are
 * this dock's own over the design system's (`@ui-kit/core/dock/layout`): the inspector, and where a view opens.
 *
 * Pure functions over plain objects, as those are: each returns a new value.
 */
import {
	docked as dockedAt,
	homeOf,
	readStoredLayout as readLayoutOf,
	type Arranged as DockArranged,
	type LayoutConfig,
	type LayoutRead,
} from '@ui-kit/core/dock';
import {
	carryInto,
	closePanel,
	groupOf,
	groupsOf,
	isSplit,
	mapGroups,
	openPanel,
	openPanels,
	revealPanel,
	sameLayout,
	sharesOf,
	shownPanels,
	splitPoints,
	tabsOf,
	unmaximized,
	withPopouts,
	withTabsBack,
	type NodeConfig,
	type SplitConfig,
	type TabGroupConfig,
} from '@ui-kit/core/dock/layout';
import type { DockPanel, PanelGates } from '#lib/explore/pane-capabilities.ts';

/** What a panel is of, by which the sidebar and the dock's menu group them, and how each group is headed: every item of
 *  the dataset, the one selected, or the tables they are read from. A plain table's items are its rows. */
const GROUPS = [
	{ of: 'all', title: 'All items', ofRows: 'All rows' },
	{ of: 'selected', title: 'Selected item', ofRows: 'Selected row' },
	{ of: 'tables', title: 'Tables', ofRows: 'Tables' },
] as const;

/** Every panel the workbench can show, in the order it is listed in, and what each is for (`about`), which is said
 *  wherever it is offered. */
export const PANELS = [
	{ id: 'results', of: 'all', title: 'Results', about: 'Search the items and list them' },
	{
		id: 'atlas',
		of: 'all',
		title: 'Atlas',
		about: 'Every item as a point, similar ones close together',
	},
	{
		id: 'graph',
		of: 'all',
		title: 'Graph',
		about: 'People, places and things, and how they relate',
	},
	{ id: 'tree', of: 'all', title: 'Tree', about: 'The topics, from broad to narrow' },
	{ id: 'player', of: 'selected', title: 'Player', about: 'See or play the item selected' },
	{
		id: 'row',
		of: 'selected',
		title: 'Values',
		about: 'All columns and values of the item selected',
	},
	{
		id: 'neighbours',
		of: 'selected',
		title: 'Similar',
		about: 'The items most like the one selected',
	},
	{
		id: 'query',
		of: 'tables',
		title: 'Query',
		about: 'Ask the tables in SQL, or the graph in Cypher',
	},
	{
		id: 'schema',
		of: 'tables',
		title: 'Schema',
		about: 'The tables, their columns and how they join',
	},
	{
		id: 'reads',
		of: 'tables',
		title: 'Load times',
		about: 'What was loaded to show this, and how long it took',
	},
] as const satisfies readonly {
	id: DockPanel;
	of: (typeof GROUPS)[number]['of'];
	title: string;
	about: string;
}[];

export type PanelId = (typeof PANELS)[number]['id'];

/** What a plain table's panels are called and are for, where that is not what a described dataset's are: its rows are
 *  searched only where it has an index for that, and its graph and its tree are made of columns the reader picks. */
const OF_ROWS: Readonly<Partial<Record<PanelId, { title?: string; about: string }>>> = {
	results: { title: 'Rows', about: 'List the table’s rows, sorted and narrowed' },
	atlas: { about: 'Every row as a point, similar ones close together' },
	graph: { about: 'What relates to what, by two columns' },
	tree: { about: 'What lies under what, from broad to narrow' },
	row: { about: 'All columns and values of the row selected' },
	query: { about: 'Ask the tables in SQL' },
};

/** A panel's name as the dock's tabs, its menu and the sidebar say it. */
export const panelTitle = (id: string, plain: boolean): string => {
	const panel = PANELS.find((p) => p.id === id);
	if (panel === undefined) return id;
	return (plain ? OF_ROWS[panel.id]?.title : undefined) ?? panel.title;
};

/** Panels of one kind, under their heading. */
export interface PanelGroup {
	title: string;
	panels: { id: PanelId; title: string; about: string }[];
}

/** Every panel, under the headings the sidebar and the dock's menu list them by. */
export const panelGroups = (plain: boolean): PanelGroup[] =>
	GROUPS.map(({ of, title, ofRows }) => ({
		title: plain ? ofRows : title,
		panels: PANELS.filter((panel) => panel.of === of).map(({ id, about }) => ({
			id,
			title: panelTitle(id, plain),
			about: (plain ? OF_ROWS[id]?.about : undefined) ?? about,
		})),
	}));

/** Whether a panel is a place to go, which the sidebar lists. What shows the item selected opens with the selection, and
 *  the load times from a panel that was slow, so neither is one; the dock's menu and "Go to…" offer them all. */
export const isPlace = (id: PanelId): boolean => !isInspector(id) && id !== 'reads';

const PANEL_IDS: ReadonlySet<string> = new Set(PANELS.map((p) => p.id));

export function isPanelId(id: string): id is PanelId {
	return PANEL_IDS.has(id);
}

/** The inspector's panels, in the order its group tabs them: what is selected, played, as its row's values, and the items
 *  nearest it. */
export const INSPECTOR = ['player', 'row', 'neighbours'] as const satisfies readonly PanelId[];

export const isInspector = (id: string): boolean => INSPECTOR.some((panel) => panel === id);

/** The views beside the results, in the order a default layout tabs them. */
const VIEW_PANELS: readonly PanelId[] = ['atlas', 'graph', 'tree', 'query', 'schema', 'reads'];

/** The views a described dataset's default layout leaves in the menu: a question of the reader's own, what the dataset is
 *  made of, and what was read. */
const ASKED_FOR: readonly PanelId[] = ['query', 'schema', 'reads'];

/** What a dataset's items are, which its default layout and its inspector are fitted to: still pages (`image`), a
 *  recording or a film (`time`), described items with no media, a text each (`text`), or a table with no descriptor
 *  (`plain`). */
export type DatasetKind = 'image' | 'time' | 'text' | 'plain';

/**
 * What a default layout is fitted to: the dataset's shape (`image` for still pages, `time` for audio and
 * video, `plain` for a table with no descriptor) and which view panels it can feed (`gates`, from
 * `pane-capabilities`).
 */
export interface LayoutFit {
	kind: DatasetKind;
	gates: PanelGates;
	/** Published labels are shown on the items, which only the Player draws. */
	labelled?: boolean;
}

/** Every panel's gate open: the fit a layout is checked against when no dataset is in view. */
const EVERY_VIEW: LayoutFit = {
	kind: 'image',
	gates: {
		results: null,
		player: null,
		row: null,
		neighbours: null,
		atlas: null,
		graph: null,
		tree: null,
		query: null,
		schema: null,
		reads: null,
	},
};

const tabGroup = (tabs: string[]): TabGroupConfig => ({
	tabs: tabs as TabGroupConfig['tabs'],
	activeTabIndex: 0,
});

/**
 * The arrangement a dataset opens with, before the person arranges it: the main panel (the results, or a plain table's
 * rows) on the left and the views the dataset declares tabbed together beside it (the atlas in front), so none hides
 * behind a menu. Nothing in it waits for a choice: the inspector opens when something is selected (`inspect`), and a
 * plain table's views, each a set-up form until the person has set it up, are opened from the dock's menu. A dataset
 * nothing describes opens on its schema beside its rows, since what it holds is the first thing its reader has to learn;
 * a described one offers its schema in the menu and the sidebar.
 *
 * Still pages (`image`) and their map share the width about evenly; a recording's or a film's results (`time`), a line
 * of words each, leave the views more of it.
 *
 * Split points stay inside horizon-layout's minimums (a tenth of the width, a fifth of the height), or it
 * renders no dock.
 */
export function defaultLayout(fit: LayoutFit = EVERY_VIEW): LayoutConfig {
	const views: PanelId[] =
		fit.kind === 'plain'
			? ['schema']
			: VIEW_PANELS.filter((id) => !ASKED_FOR.includes(id) && fit.gates[id] === null);
	if (views.length === 0) return { root: tabGroup(['results']) };
	return {
		root: {
			direction: 'horizontal',
			views: [tabGroup(['results']), tabGroup(views)],
			splitPoints: [MAIN_SHARE[fit.kind]],
		},
	};
}

/** The main panel's share of what it and the views beside it have. */
const MAIN_SHARE: Readonly<Record<DatasetKind, number>> = {
	image: 0.5161,
	time: 0.4,
	text: 0.5161,
	plain: 0.5,
};

/**
 * The share of the dock's width the inspector opens with, by what it shows and whether the main panel stands alone.
 *
 * A portrait page needs the full height and about two fifths of the width (fitted into less it is drawn too small to
 * read); a film's picture is what the reader looks at, so it takes more; a row's values (an item with no media, a plain
 * table's row) are a column of short lines.
 * Beside the main panel alone each has more room.
 */
const INSPECTOR_SHARE: Readonly<Record<DatasetKind, { alone: number; beside: number }>> = {
	image: { alone: 0.58, beside: 0.38 },
	time: { alone: 0.6, beside: 0.44 },
	text: { alone: 0.4, beside: 0.3 },
	plain: { alone: 0.4, beside: 0.3 },
};

/** What this dock holds: beside what any does, where the inspector stood while it is out of it (null where it never was
 *  in it). */
export interface Arranged extends DockArranged {
	readonly place: Stood | null;
}

/** `layout` as this dock holds it with every panel in it. */
export const docked = (layout: LayoutConfig): Arranged => ({ ...dockedAt(layout), place: null });

/** The arrangement, every panel docked, as it was when the inspector left the dock. The reader `closed` it, or it was put
 *  away because nothing is selected (`putAway`), and then what is stored holds it still. */
export interface Stood {
	layout: LayoutConfig;
	closed: boolean;
}

/*
 * The inspector: the Player, Row and Similar panels as the tabs of one group, those the dataset can feed (a described
 * one with no vectors has no Similar; a plain table's is Row alone: nothing describes
 * its media to a player, and Row previews a cell's picture or sound). It opens on the right when something is selected
 * and closes as one. A dock opened with nothing selected, or whose open item the reader closed, has it put away, since
 * it would stand empty. Closed or put away, it opens again where it stood, by the rule a popped-out panel comes back by.
 */

const inspectorOf = ({ gates }: LayoutFit): readonly PanelId[] =>
	INSPECTOR.filter((id) => gates[id] === null);

/** The inspector's tab in front when it opens on the right: Row where the items have no media to play and no labels are
 *  shown on them, else Player. */
const frontOf = (fit: LayoutFit): PanelId =>
	fit.kind === 'text' && !fit.labelled ? 'row' : (inspectorOf(fit)[0] ?? 'row');

/** Whether what is selected is shown in full: an inspector's tab is open, or a maximized view shows it beside itself. */
export function inspecting(config: LayoutConfig): boolean {
	return config.maximizedView !== undefined || [...openPanels(config)].some(isInspector);
}

/** `config` with a group of `tabs` on its right at `share` of its width, the rest keeping their proportions. */
function onTheRight(
	config: LayoutConfig,
	tabs: readonly PanelId[],
	share: (typeof INSPECTOR_SHARE)[DatasetKind],
): LayoutConfig {
	const group = tabGroup([...tabs]);
	const { root } = config;
	if (root === undefined) return { ...config, root: group };
	const columns = isSplit(root) && root.direction === 'horizontal' ? root : null;
	const width = columns ? share.beside : share.alone;
	return {
		...config,
		root: {
			direction: 'horizontal',
			views: columns ? [...columns.views, group] : [root, group],
			splitPoints: splitPoints(
				[...(columns ? sharesOf(columns) : [1]).map((s) => s * (1 - width)), width],
				'horizontal',
			),
		},
	};
}

/** `config`, which holds the last of the inspector's `tabs` still open, with those closed before it back beside it. */
function whole(config: LayoutConfig, tabs: readonly PanelId[]): LayoutConfig {
	const stood = tabsOf(config.root);
	const beside = tabs.find((id) => stood.includes(id));
	const missing = tabs.filter((id) => !stood.includes(id));
	if (config.root === undefined || beside === undefined || missing.length === 0) return config;
	return {
		...config,
		root: mapGroups(config.root, (g) => {
			if (!g.tabs.includes(beside)) return g;
			const all = withTabsBack(tabs, g.tabs, new Set(missing)) as TabGroupConfig['tabs'];
			return { tabs: all, activeTabIndex: all.indexOf(g.tabs[g.activeTabIndex]!) };
		}),
	};
}

/** `now`, every panel docked, with the inspector's tabs that left it where they stood in `place` and what the reader
 *  moved since kept; null where the splits themselves changed since. */
function backIn(place: LayoutConfig, now: LayoutConfig): LayoutConfig | null {
	const docked = tabsOf(now.root);
	return carryInto(
		place,
		now,
		tabsOf(place.root).filter((id) => isInspector(id) && !docked.includes(id)),
	);
}

/** What is maximized once the inspector that was put away is back in the dock: what is so `now`, else its own panel that
 *  was then. */
function maximizedAgain({ place }: Arranged, now: LayoutConfig): string | undefined {
	const was = place === null || place.closed ? undefined : place.layout.maximizedView;
	return now.maximizedView ?? (was !== undefined && isInspector(was) ? was : undefined);
}

/** What is stored and saved as a view: every panel docked, none in a window that closes with its page, and the inspector
 *  as it stood when it was put away. */
export function storedOf(at: Arranged): LayoutConfig {
	const now = homeOf(at);
	const back = at.place === null || at.place.closed ? null : backIn(at.place.layout, now);
	if (back === null) return now;
	const max = maximizedAgain(at, now);
	return max === undefined ? back : { ...back, maximizedView: max };
}

/** Whether the inspector is out of the dock because nothing was selected, not by the reader's own closing. */
const isPutAway = ({ place }: Arranged): boolean => place !== null && !place.closed;

/** The inspector opened: where it stood, the tab that was in front there in front again and the one that was maximized
 *  maximized, unless `front` is asked for; else on the right, `frontOf` the dataset in front. Another panel maximized
 *  stays so over it. */
function openInspector(at: Arranged, fit: LayoutFit, front?: PanelId): Arranged {
	const now = homeOf(at);
	const docked = tabsOf(now.root);
	const back = at.place === null ? null : backIn(at.place.layout, now);
	const max = front === undefined && back !== null ? maximizedAgain(at, now) : now.maximizedView;
	let next = unmaximized(
		back ??
			onTheRight(
				unmaximized(now),
				inspectorOf(fit).filter((id) => !docked.includes(id)),
				INSPECTOR_SHARE[fit.kind],
			),
	);
	const tabs = tabsOf(next.root).filter(isInspector);
	const shows = shownPanels(next);
	if (front !== undefined) next = revealPanel(openPanel(next, front, tabs[0]), front);
	else if (back === null || !tabs.some((id) => shows.includes(id)))
		next = revealPanel(next, tabs.includes(frontOf(fit)) ? frontOf(fit) : tabs[0]!);
	return {
		...withPopouts(
			max === undefined ? next : { ...next, maximizedView: max },
			at.layout.popouts ?? [],
		),
		place: null,
	};
}

/**
 * Something was selected: the inspector shows it. Closed or put away, it opens (`openInspector`); open with a tab in
 * front, nothing moves, whichever tab the reader chose; open behind other tabs, it is brought in front. Under a maximized
 * panel only one out of the dock changes, to be there once the panel is restored.
 */
export function inspect(at: Arranged, fit: LayoutFit): Arranged {
	const open = openPanels(at.layout);
	const tabs = inspectorOf(fit).filter((id) => open.has(id));
	if (tabs.length === 0 || isPutAway(at)) return openInspector(at, fit);
	const shows = shownPanels(at.layout);
	if (at.layout.maximizedView !== undefined || tabs.some((id) => shows.includes(id))) return at;
	return {
		...at,
		layout: revealPanel(at.layout, tabs.includes(frontOf(fit)) ? frontOf(fit) : tabs[0]!),
	};
}

/**
 * Nothing is selected, so the inspector would stand empty: its docked tabs leave the dock, and its room goes to the other
 * panels, until the next selection opens it where it stood (`inspect`). `at` itself where none of them is in front, or
 * where the dock holds nothing else.
 */
export function putAway(at: Arranged): Arranged {
	const tabs = tabsOf(at.layout.root).filter(isInspector);
	const shows = shownPanels(unmaximized(at.layout));
	if (!tabs.some((id) => shows.includes(id))) return at;
	if (tabs.reduce(closePanel, at.layout).root === undefined) return at;
	const now = homeOf(at);
	return {
		...withPopouts(tabs.reduce(closePanel, now), at.layout.popouts ?? []),
		place: { layout: now, closed: false },
	};
}

/** Whether the reader arranged `now` otherwise than `saved`, each as it is stored (`storedOf`), in a dataset of `kind`. A
 *  saved arrangement with no inspector says nothing of one: what stands open of it where it opens by itself, whichever
 *  tab is in front, is no change. */
export function rearranged(saved: LayoutConfig, now: LayoutConfig, kind: DatasetKind): boolean {
	if (sameLayout(saved, now)) return false;
	if (tabsOf(saved.root).some(isInspector)) return true;
	const open = tabsOf(now.root);
	const tabs = INSPECTOR.filter((id) => open.includes(id));
	const { root } = onTheRight(saved, tabs, INSPECTOR_SHARE[kind]);
	return !tabs.some((front) =>
		sameLayout({ ...saved, root: revealPanel({ root }, front).root }, now),
	);
}

const holdsMain = (node: NodeConfig): boolean => !isSplit(node) && node.tabs.includes('results');

/** `node` with `group` in a column of its own right of the main panel, sharing its room, `share` of it the main panel's. */
function besideMain(node: NodeConfig, group: TabGroupConfig, share: number): NodeConfig {
	if (holdsMain(node))
		return { direction: 'horizontal', views: [node, group], splitPoints: [share] };
	if (!isSplit(node)) return node;
	const at = node.direction === 'horizontal' ? node.views.findIndex(holdsMain) : -1;
	if (at === -1)
		return {
			...node,
			views: node.views.map((v) => besideMain(v, group, share)) as SplitConfig['views'],
		};
	const shares = sharesOf(node);
	const room = shares[at]!;
	return {
		direction: 'horizontal',
		views: node.views.toSpliced(at + 1, 0, group) as SplitConfig['views'],
		splitPoints: splitPoints(
			shares.toSpliced(at, 1, room * share, room * (1 - share)),
			'horizontal',
		),
	};
}

/** Where a view asked for from nowhere (a link) stands among the tabs of its group: before the first that comes after it in
 *  the order views open in, so one that could not be fed for a while is where it was once it is. */
const inOrder =
	(id: PanelId) =>
	(tabs: readonly string[]): number => {
		const at = tabs.findIndex(
			(tab) => VIEW_PANELS.findIndex((v) => v === tab) > VIEW_PANELS.indexOf(id),
		);
		return at === -1 ? tabs.length : at;
	};

/** The closed view `id` opened in `config` (every panel docked): in the group holding `beside`, or, asked for from
 *  nowhere, with the views open already. The first view opens in a column beside the main panel, from its own group's
 *  control too, never over what it is a view of. */
function openView(
	config: LayoutConfig,
	id: PanelId,
	share: number,
	beside: string | undefined,
): LayoutConfig {
	const { root } = config;
	if (root === undefined) return openPanel(config, id);
	const groups = groupsOf(root);
	const views = groups.find((g) => VIEW_PANELS.some((view) => g.tabs.includes(view)));
	const from = beside === undefined ? views : groupOf(root, beside);
	if (from !== undefined && (views !== undefined || !holdsMain(from)))
		return openPanel(config, id, from.tabs[0], beside === undefined ? inOrder(id) : undefined);
	return groups.some(holdsMain)
		? { ...config, root: besideMain(root, tabGroup([id]), share) }
		: openPanel(config, id, beside);
}

/**
 * Bring `id` in front, as the sidebar's rows, the dock's menu and a link do: a closed one is opened, one of the
 * inspector's in its place (beside its other tab where that is open), a view as `openView` says, the main panel as a tab
 * of the group holding `beside`, else of the first.
 */
export function bring(at: Arranged, id: PanelId, fit: LayoutFit, beside?: string): Arranged {
	if (openPanels(at.layout).has(id)) return { ...at, layout: revealPanel(at.layout, id) };
	const restored = { ...at, layout: unmaximized(at.layout) };
	const now = homeOf(restored);
	const opened = (layout: LayoutConfig): Arranged => ({
		...at,
		...withPopouts(layout, at.layout.popouts ?? []),
	});
	if (VIEW_PANELS.includes(id)) return opened(openView(now, id, MAIN_SHARE[fit.kind], beside));
	if (!inspectorOf(fit).includes(id)) return opened(openPanel(now, id, beside));
	const other = INSPECTOR.find((tab) => tabsOf(now.root).includes(tab));
	return other === undefined || isPutAway(at)
		? openInspector(restored, fit, id)
		: opened(openPanel(now, id, other));
}

/** Close `ids` wherever they are. When that closes the last of the inspector, where it stood is kept, whole. */
export function closePanels(at: Arranged, ids: readonly string[], fit: LayoutFit): Arranged {
	const layout = ids.reduce(closePanel, at.layout);
	const was = [...openPanels(at.layout)].some(isInspector);
	const is = [...openPanels(layout)].some(isInspector);
	if (!was || is) return { ...at, layout };
	const place = whole(homeOf(at), inspectorOf(fit));
	return { ...at, layout, place: { layout: place, closed: true } };
}

/** A stored value as a layout this workbench can show. */
export function readStoredLayout(raw: unknown): LayoutRead {
	const read = readLayoutOf(raw, [...PANEL_IDS]);
	return read.status === 'unreadable'
		? { ...read, detail: `the stored layout is not one this workbench can show: ${read.detail}` }
		: read;
}
