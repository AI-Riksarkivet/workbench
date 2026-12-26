/**
 * The dataset dock's layout: which panels exist, the arrangement a first visit opens with, and the
 * edits the dock's own controls make to a `LayoutConfig` (close a panel, open one, read a stored one).
 *
 * Pure functions over plain objects, so the arrangement a person saves is the arrangement they get
 * back: `horizon-layout` takes the whole layout as ONE bindable value, and everything here returns a
 * new value rather than reaching into the library's state.
 */
import {
	parseLayoutConfig,
	validateConfig,
	type Id,
	type LayoutConfig,
	type NodeConfig,
	type SplitConfig,
	type TabGroupConfig,
} from 'horizon-layout';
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
	{ id: 'row', of: 'selected', title: 'Row', about: 'All columns and values of the item selected' },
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

const PANEL_IDS: ReadonlySet<string> = new Set(PANELS.map((p) => p.id));

export function isPanelId(id: string): id is PanelId {
	return PANEL_IDS.has(id);
}

/** The inspector's panels, in the order its group tabs them: what is selected, played, as its row's values, and the items
 *  nearest it. */
export const INSPECTOR = ['player', 'row', 'neighbours'] as const satisfies readonly PanelId[];

export const isInspector = (id: Id): boolean => INSPECTOR.some((panel) => panel === id);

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

const tabGroup = (tabs: Id[]): TabGroupConfig => ({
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

const isSplit = (node: NodeConfig): node is SplitConfig => 'splitPoints' in node;

function tabsOf(node: NodeConfig | undefined): Id[] {
	if (node === undefined) return [];
	return isSplit(node) ? node.views.flatMap((v) => tabsOf(v)) : [...node.tabs];
}

/** Every panel on screen: docked in a group, popped out, or maximized. */
function openPanels(config: LayoutConfig): Set<Id> {
	return new Set([...tabsOf(config.root), ...(config.popouts ?? [])]);
}

/** The panels the picker offers: every known panel not on screen. */
export function closedPanels(config: LayoutConfig): PanelId[] {
	const open = openPanels(config);
	return PANELS.map((p) => p.id).filter((id) => !open.has(id));
}

/** A split's children's shares of it, from its split points. */
function sharesOf(split: SplitConfig): number[] {
	const bounds = [0, ...split.splitPoints, 1];
	return split.views.map((_, i) => bounds[i + 1]! - bounds[i]!);
}

/** Split points from children's shares (in proportion to their sum), rounded to the 4 decimals a layout keeps. */
function pointsOf(shares: readonly number[]): SplitConfig['splitPoints'] {
	const total = shares.reduce((sum, share) => sum + share, 0);
	const points: number[] = [];
	let edge = 0;
	for (const share of shares.slice(0, -1)) {
		edge += share / total;
		points.push(Number(edge.toFixed(4)));
	}
	return points as SplitConfig['splitPoints'];
}

/** `node` without the tabs in `out`, or undefined when nothing is left of it; a split left with one child is replaced by
 *  that child, as the library does when a drag empties a group. A split that loses a child spreads its share over the
 *  rest in proportion, so the survivors keep their relative sizes; a node that loses nothing is `node` itself. */
function withoutTabs(node: NodeConfig, out: ReadonlySet<Id>): NodeConfig | undefined {
	if (!isSplit(node)) {
		if (!node.tabs.some((t) => out.has(t))) return node;
		const active = node.tabs[node.activeTabIndex];
		const tabs = node.tabs.filter((t) => !out.has(t));
		if (tabs.length === 0) return undefined;
		// The tab in front stays there; one taken away leaves the tab that took its place in front.
		const kept = active === undefined ? -1 : tabs.indexOf(active);
		const before = node.tabs.slice(0, node.activeTabIndex).filter((t) => !out.has(t)).length;
		return {
			tabs: tabs as TabGroupConfig['tabs'],
			activeTabIndex: kept !== -1 ? kept : Math.min(before, tabs.length - 1),
		};
	}
	const shares = sharesOf(node);
	const kept: { node: NodeConfig; share: number }[] = [];
	node.views.forEach((child, i) => {
		const next = withoutTabs(child, out);
		if (next !== undefined) kept.push({ node: next, share: shares[i]! });
	});
	if (kept.length === 0) return undefined;
	if (kept.length === 1) return kept[0]!.node;
	if (kept.length === node.views.length) {
		if (kept.every((k, i) => k.node === node.views[i])) return node;
		return { ...node, views: kept.map((k) => k.node) as SplitConfig['views'] };
	}
	return {
		direction: node.direction,
		views: kept.map((k) => k.node) as SplitConfig['views'],
		splitPoints: pointsOf(kept.map((k) => k.share)),
	};
}

/** Close a panel wherever it is: docked, popped out or maximized. */
export function closePanel(config: LayoutConfig, id: Id): LayoutConfig {
	const root = config.root === undefined ? undefined : withoutTabs(config.root, new Set([id]));
	const popouts = (config.popouts ?? []).filter((p) => p !== id);
	return {
		...(root ? { root } : {}),
		...(config.maximizedView && config.maximizedView !== id
			? { maximizedView: config.maximizedView }
			: {}),
		...(popouts.length > 0 ? { popouts } : {}),
	};
}

/** The tab group holding `id`, or the first group when none does. */
function groupOf(node: NodeConfig, id: Id | undefined): TabGroupConfig | undefined {
	if (!isSplit(node)) return id === undefined || node.tabs.includes(id) ? node : undefined;
	for (const child of node.views) {
		const found = groupOf(child, id);
		if (found) return found;
	}
	return undefined;
}

/** Every tab group under `node`, in order. */
const groupsOf = (node: NodeConfig): TabGroupConfig[] =>
	isSplit(node) ? node.views.flatMap((v) => groupsOf(v)) : [node];

function mapGroups(node: NodeConfig, fn: (group: TabGroupConfig) => TabGroupConfig): NodeConfig {
	if (!isSplit(node)) return fn(node);
	return { ...node, views: node.views.map((v) => mapGroups(v, fn)) as SplitConfig['views'] };
}

/**
 * Open a closed panel as the active tab of the group that holds `beside` (the group whose control
 * was used), or of the first group, last or where `placed` says; an empty dock gets a group of its own.
 */
export function openPanel(
	config: LayoutConfig,
	id: Id,
	beside?: Id,
	placed: (tabs: readonly Id[]) => number = (tabs) => tabs.length,
): LayoutConfig {
	if (openPanels(config).has(id)) return config;
	const { root } = config;
	if (root === undefined) return { ...config, root: { tabs: [id], activeTabIndex: 0 } };
	const target = groupOf(root, beside) ?? groupOf(root, undefined);
	return {
		...config,
		root: mapGroups(root, (group) =>
			group === target
				? {
						tabs: group.tabs.toSpliced(placed(group.tabs), 0, id) as TabGroupConfig['tabs'],
						activeTabIndex: placed(group.tabs),
					}
				: group,
		),
	};
}

/** The panels a person sees now: the front tab of every group, every popped-out panel, or the maximized
 *  one alone. */
export function shownPanels(config: LayoutConfig): Id[] {
	if (config.maximizedView) return [config.maximizedView];
	const fronts = (node: NodeConfig | undefined): Id[] =>
		node === undefined
			? []
			: isSplit(node)
				? node.views.flatMap((v) => fronts(v))
				: node.tabs[node.activeTabIndex] !== undefined
					? [node.tabs[node.activeTabIndex]!]
					: [];
	return [...fronts(config.root), ...(config.popouts ?? [])];
}

/**
 * Bring `id` in front of the person: a maximized other panel is restored, a tab behind another is
 * brought to the front of its group, and a closed panel is opened. One already shown is left as it is.
 */
export function revealPanel(config: LayoutConfig, id: Id): LayoutConfig {
	if (shownPanels(config).includes(id)) return config;
	let next: LayoutConfig = config;
	if (next.maximizedView !== undefined) {
		next = { ...next };
		delete next.maximizedView;
		if (shownPanels(next).includes(id)) return next;
	}
	const { root } = next;
	if (root === undefined || groupOf(root, id) === undefined) return openPanel(next, id);
	return {
		...next,
		root: mapGroups(root, (g) =>
			g.tabs.includes(id) ? { ...g, activeTabIndex: g.tabs.indexOf(id) } : g,
		),
	};
}

/** Maximize the open `id`; a popped-out panel is left in its window. */
export function maximizePanel(config: LayoutConfig, id: Id): LayoutConfig {
	// A popped-out panel already fills a window of its own, and the library shows no maximized view that is in one.
	return config.popouts?.includes(id) ? config : { ...config, maximizedView: id };
}

/**
 * The least share of a split a pane may have, by the split's direction: horizon-layout's minimum ratios (0.1 of the
 * width, 0.2 of the height, its defaults, which the dock keeps), with a step of the 4 decimals split points are stored
 * with, so a pane left exactly at its minimum is not rounded under it.
 */
const MIN_SHARE: Readonly<Record<SplitConfig['direction'], number>> = {
	horizontal: 0.1001,
	vertical: 0.2001,
};

/** `shares` (summing to 1) with every one at least `min`, those under it raised from what the rest hold above it, in
 *  proportion; undefined when `min` cannot fit them all. */
function atLeast(shares: readonly number[], min: number): number[] | undefined {
	if (shares.length * min > 1) return undefined;
	const short = shares.reduce((sum, s) => sum + Math.max(0, min - s), 0);
	if (short === 0) return [...shares];
	const spare = shares.reduce((sum, s) => sum + Math.max(0, s - min), 0);
	return shares.map((s) => (s < min ? min : s - (s - min) * (short / spare)));
}

/** Whether the dock can show `config`: the library's own check, at its limits. */
export function showable(config: LayoutConfig): boolean {
	try {
		validateConfig(config, KNOWN);
		return true;
	} catch {
		return false;
	}
}

/*
 * Popped-out panels. While any panel is out, the dock keeps ONE home arrangement: the layout with every popped-out panel
 * docked, as it was when the first left. What the dock shows is `home` with the panels still out closed (`shown`, which
 * keeps the survivors' proportions), and a panel coming back is that again with one fewer out: the last back is `home`
 * itself, so out and back in any orders is the arrangement it was. What is stored and saved as a view is `home`
 * (`storedOf`), since a popout's window closes with its page.
 *
 * A docked edit while panels are out (a divider moved, a tab brought in front or closed, a panel opened or moved) is
 * carried into home by one rule (`homeOf`): where the edited layout still has the splits and groups home shows, home
 * takes the edit in them. A moved divider's panes keep their new proportions and the panes out keep their shares, every
 * pane at least its minimum; a group takes the tabs it was given (a tab moved, opened or closed, brought in front), and
 * a panel out of it keeps its place among them. A group is the one it was while it holds a tab it held. Any other edit
 * changed the splits themselves (a split of a tab's own, a group emptied by a move): the edited layout becomes home, each
 * panel still out docked behind the tabs of the group holding the most of the tabs it stood with, else of the first.
 */

/** `home` as the dock shows it with the panels in `out` popped out. */
function shown(home: LayoutConfig, out: readonly Id[]): LayoutConfig {
	const gone = new Set(out);
	const root = home.root === undefined ? undefined : withoutTabs(home.root, gone);
	const max = home.maximizedView;
	return {
		...(root ? { root } : {}),
		...(max !== undefined && !gone.has(max) ? { maximizedView: max } : {}),
		...(out.length > 0 ? { popouts: [...out] } : {}),
	};
}

const sameShares = (a: readonly number[], b: readonly number[]): boolean =>
	a.length === b.length && a.every((x, i) => x === b[i]);

/** `tabs` with each of `home`'s tabs in `out` put back among them: after the nearest tab before it in `home`, else before
 *  the nearest after it. */
function withOutTabs(home: readonly Id[], tabs: readonly Id[], out: ReadonlySet<Id>): Id[] {
	const all = [...tabs];
	for (const [at, id] of home.entries()) {
		if (!out.has(id)) continue;
		const earlier = home.slice(0, at).findLast((t) => all.includes(t));
		const later = home.slice(at + 1).find((t) => all.includes(t));
		const index =
			earlier !== undefined
				? all.indexOf(earlier) + 1
				: later !== undefined
					? all.indexOf(later)
					: 0;
		all.splice(index, 0, id);
	}
	return all;
}

/** `home`'s node carrying the edit `edited` makes to it as shown with `out` popped out, or null when `edited` has not
 *  the splits and groups `home` shows. `home` holds a tab not out. */
function carryEdit(home: NodeConfig, edited: NodeConfig, out: ReadonlySet<Id>): NodeConfig | null {
	if (!isSplit(home)) {
		if (isSplit(edited)) return null;
		if (!home.tabs.some((t) => !out.has(t) && edited.tabs.includes(t))) return null;
		const tabs = withOutTabs(home.tabs, edited.tabs, out) as TabGroupConfig['tabs'];
		const front = edited.tabs[edited.activeTabIndex]!;
		// An out tab in front of home stays there, to come back in front, while home shows the tab now in front without it.
		const was = home.tabs[home.activeTabIndex]!;
		const kept = { tabs, activeTabIndex: tabs.indexOf(was) };
		const shows = out.has(was) ? (withoutTabs(kept, out) as TabGroupConfig) : undefined;
		const next =
			shows?.tabs[shows.activeTabIndex] === front
				? kept
				: { tabs, activeTabIndex: tabs.indexOf(front) };
		const same =
			next.activeTabIndex === home.activeTabIndex &&
			tabs.length === home.tabs.length &&
			tabs.every((t, i) => t === home.tabs[i]);
		return same ? home : next;
	}
	const kept = home.views.flatMap((v, i) => (withoutTabs(v, out) === undefined ? [] : [i]));
	if (kept.length === 1) {
		const at = kept[0]!;
		const child = carryEdit(home.views[at]!, edited, out);
		if (child === null) return null;
		if (child === home.views[at]) return home;
		return {
			...home,
			views: home.views.map((v, i) => (i === at ? child : v)) as SplitConfig['views'],
		};
	}
	if (
		!isSplit(edited) ||
		edited.direction !== home.direction ||
		edited.views.length !== kept.length
	)
		return null;
	const views = [...home.views];
	for (const [j, i] of kept.entries()) {
		const child = carryEdit(home.views[i]!, edited.views[j]!, out);
		if (child === null) return null;
		views[i] = child;
	}
	const shares = sharesOf(home);
	const asShown = pointsOf(kept.map((i) => shares[i]!));
	let points = home.splitPoints;
	if (!sameShares(asShown, edited.splitPoints)) {
		// The divider was moved: the panes shown keep the room they had together, in the proportions they were given.
		const room = kept.reduce((sum, i) => sum + shares[i]!, 0);
		const given = sharesOf(edited);
		const next = [...shares];
		for (const [j, i] of kept.entries()) next[i] = room * given[j]!;
		const fitted = atLeast(next, MIN_SHARE[home.direction]);
		if (fitted !== undefined) points = pointsOf(fitted);
	}
	if (points === home.splitPoints && views.every((v, i) => v === home.views[i])) return home;
	return { direction: home.direction, views: views as SplitConfig['views'], splitPoints: points };
}

/** `edited` with each of `out` docked behind the tabs of the group holding the most of the tabs it stood with in `home`,
 *  else of the first group: home after an edit `carryEdit` cannot carry. */
function dockedBeside(
	home: LayoutConfig | null,
	edited: LayoutConfig,
	out: readonly Id[],
): LayoutConfig {
	let root = edited.root;
	for (const id of out) {
		if (root === undefined) {
			root = { tabs: [id] as TabGroupConfig['tabs'], activeTabIndex: 0 };
			continue;
		}
		const beside = new Set(home?.root === undefined ? [] : groupOf(home.root, id)?.tabs);
		const held = (g: TabGroupConfig): number => g.tabs.filter((t) => beside.has(t)).length;
		const target = groupsOf(root).reduce((most, g) => (held(g) > held(most) ? g : most));
		root = mapGroups(root, (g) =>
			g === target
				? { tabs: [...g.tabs, id] as TabGroupConfig['tabs'], activeTabIndex: g.activeTabIndex }
				: g,
		);
	}
	return {
		...(root ? { root } : {}),
		...(edited.maximizedView !== undefined ? { maximizedView: edited.maximizedView } : {}),
	};
}

/** `home` with any docked edit made since in `layout`, which lacks the panels in `out`, carried into it (the rule above);
 *  null where it cannot take the edit. */
function carriedInto(
	home: LayoutConfig | null,
	layout: LayoutConfig,
	out: readonly Id[],
): LayoutConfig | null {
	const gone = new Set(out);
	const docked = new Set(tabsOf(layout.root));
	const homeTabs = home === null ? [] : tabsOf(home.root);
	if (home !== null && out.every((id) => homeTabs.includes(id))) {
		// Panels closed while out are closed in home too; the rest is carried where they stood.
		const closed = new Set(homeTabs.filter((t) => !gone.has(t) && !docked.has(t)));
		const base =
			home.root === undefined || closed.size === 0 ? home.root : withoutTabs(home.root, closed);
		const max = layout.maximizedView;
		if (base === undefined || tabsOf(base).every((t) => gone.has(t))) {
			if (layout.root === undefined)
				return {
					...(base ? { root: base } : {}),
					...(max !== undefined ? { maximizedView: max } : {}),
				};
		} else if (layout.root !== undefined) {
			const root = carryEdit(base, layout.root, gone);
			if (root !== null) {
				const next = { root, ...(max !== undefined ? { maximizedView: max } : {}) };
				if (showable(next)) return next;
			}
		}
	}
	return null;
}

/** Home, given the layout as the dock holds it now with the panels in `out` popped out: `home` with the edits made since,
 *  else the layout with those panels docked beside the tabs they stood with. */
const carried = (
	home: LayoutConfig | null,
	layout: LayoutConfig,
	out: readonly Id[],
): LayoutConfig => carriedInto(home, layout, out) ?? dockedBeside(home, layout, out);

/** What the dock holds: the layout it shows; its home while any panel is popped out (else null); and, while the
 *  inspector is out of the dock, where it stood (null where it never was in it). */
export interface Arranged {
	layout: LayoutConfig;
	home: LayoutConfig | null;
	place: Stood | null;
}

/** The arrangement, every panel docked, as it was when the inspector left the dock. The reader `closed` it, or it was put
 *  away because nothing is selected (`putAway`), and then what is stored holds it still. */
export interface Stood {
	layout: LayoutConfig;
	closed: boolean;
}

/** The arrangement with every popped-out panel docked where it stands in `home`. */
function homeOf({ layout, home }: Arranged): LayoutConfig {
	const out = layout.popouts ?? [];
	return out.length === 0 ? layout : carried(home, layout, out);
}

/** `home`, an arrangement with every panel docked, as the dock holds it with the panels in `out` popped out. */
const withOut = (home: LayoutConfig, out: readonly Id[]): Pick<Arranged, 'layout' | 'home'> =>
	out.length === 0 ? { layout: home, home: null } : { layout: shown(home, out), home };

/** Pop the docked `id` out into a window of its own. */
export function popOut(at: Arranged, id: Id): Arranged {
	return { ...at, ...withOut(homeOf(at), [...(at.layout.popouts ?? []), id]) };
}

/** The popped-out `id` docked again where it stands in `home`, its window closed (the library may already have dropped
 *  it from `popouts`). */
export function dockBack(at: Arranged, id: Id): Arranged {
	const out = (at.layout.popouts ?? []).filter((p) => p !== id);
	return { ...at, ...withOut(carried(at.home, at.layout, [...out, id]), out) };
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

/** The inspector's tab in front when it opens on the right: Row where the items have no media to play, else Player. */
const frontOf = (fit: LayoutFit): PanelId =>
	fit.kind === 'text' ? 'row' : (inspectorOf(fit)[0] ?? 'row');

/** `config` with nothing maximized. */
export function unmaximized(config: LayoutConfig): LayoutConfig {
	const next = { ...config };
	delete next.maximizedView;
	return next;
}

/** Whether what is selected is shown in full: an inspector's tab is open, or a maximized view shows it beside itself. */
export function inspecting(config: LayoutConfig): boolean {
	return config.maximizedView !== undefined || [...openPanels(config)].some(isInspector);
}

/** Points for a horizontal split of `shares`, no pane under its minimum: the dock's eight panels, a column each, all fit. */
const columnPoints = (shares: readonly number[]): SplitConfig['splitPoints'] =>
	pointsOf(atLeast(shares, MIN_SHARE.horizontal) ?? shares);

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
			splitPoints: columnPoints([
				...(columns ? sharesOf(columns) : [1]).map((s) => s * (1 - width)),
				width,
			]),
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
			const all = withOutTabs(tabs, g.tabs, new Set(missing)) as TabGroupConfig['tabs'];
			return { tabs: all, activeTabIndex: all.indexOf(g.tabs[g.activeTabIndex]!) };
		}),
	};
}

/** `now`, every panel docked, with the inspector's tabs that left it where they stood in `place` and what the reader
 *  moved since kept; null where the splits themselves changed since. */
function backIn(place: LayoutConfig, now: LayoutConfig): LayoutConfig | null {
	const docked = tabsOf(now.root);
	return carriedInto(
		place,
		now,
		tabsOf(place.root).filter((id) => isInspector(id) && !docked.includes(id)),
	);
}

/** What is maximized once the inspector that was put away is back in the dock: what is so `now`, else its own panel that
 *  was then. */
function maximizedAgain({ place }: Arranged, now: LayoutConfig): Id | undefined {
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
		...withOut(max === undefined ? next : { ...next, maximizedView: max }, at.layout.popouts ?? []),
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
		...withOut(tabs.reduce(closePanel, now), at.layout.popouts ?? []),
		place: { layout: now, closed: false },
	};
}

/** How far a divider's point may stand from another and be the same: panels that open and close again round it. */
const HAIR = 0.001;

function sameNode(a: NodeConfig, b: NodeConfig): boolean {
	if (isSplit(a) && isSplit(b))
		return (
			a.direction === b.direction &&
			a.views.length === b.views.length &&
			a.views.every((view, i) => sameNode(view, b.views[i]!)) &&
			a.splitPoints.every((point, i) => Math.abs(point - b.splitPoints[i]!) < HAIR)
		);
	if (isSplit(a) || isSplit(b)) return false;
	return a.activeTabIndex === b.activeTabIndex && `${a.tabs}` === `${b.tabs}`;
}

const sameLayout = (a: LayoutConfig, b: LayoutConfig): boolean =>
	a.maximizedView === b.maximizedView &&
	(a.root === undefined || b.root === undefined ? a.root === b.root : sameNode(a.root, b.root));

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
		splitPoints: columnPoints(shares.toSpliced(at, 1, room * share, room * (1 - share))),
	};
}

/** Where a view asked for from nowhere (a link) stands among the tabs of its group: before the first that comes after it in
 *  the order views open in, so one that could not be fed for a while is where it was once it is. */
const inOrder =
	(id: PanelId) =>
	(tabs: readonly Id[]): number => {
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
	beside: Id | undefined,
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
export function bring(at: Arranged, id: PanelId, fit: LayoutFit, beside?: Id): Arranged {
	if (openPanels(at.layout).has(id)) return { ...at, layout: revealPanel(at.layout, id) };
	const restored = { ...at, layout: unmaximized(at.layout) };
	const now = homeOf(restored);
	const opened = (layout: LayoutConfig): Arranged => ({
		...at,
		...withOut(layout, at.layout.popouts ?? []),
	});
	if (VIEW_PANELS.includes(id)) return opened(openView(now, id, MAIN_SHARE[fit.kind], beside));
	if (!inspectorOf(fit).includes(id)) return opened(openPanel(now, id, beside));
	const other = INSPECTOR.find((tab) => tabsOf(now.root).includes(tab));
	return other === undefined || isPutAway(at)
		? openInspector(restored, fit, id)
		: opened(openPanel(now, id, other));
}

/** Close `ids` wherever they are. When that closes the last of the inspector, where it stood is kept, whole. */
export function closePanels(at: Arranged, ids: readonly Id[], fit: LayoutFit): Arranged {
	const layout = ids.reduce(closePanel, at.layout);
	const was = [...openPanels(at.layout)].some(isInspector);
	const is = [...openPanels(layout)].some(isInspector);
	if (!was || is) return { ...at, layout };
	const place = whole(homeOf(at), inspectorOf(fit));
	return { ...at, layout, place: { layout: place, closed: true } };
}

/** The three outcomes of reading a stored layout. `unreadable` means one exists and could not be
 *  read: it is reported and never replaced by the default, so no save overwrites it. */
export type LayoutRead =
	| { readonly status: 'ok'; readonly layout: LayoutConfig }
	| { readonly status: 'absent' }
	| { readonly status: 'unreadable'; readonly detail: string };

const KNOWN: ReadonlyMap<Id, true> = new Map(PANELS.map((p) => [p.id, true] as const));

/** A stored value as a layout this workbench can show: parsed, then validated against its panels. */
export function readStoredLayout(raw: unknown): LayoutRead {
	try {
		const layout = parseLayoutConfig(raw);
		validateConfig(layout, KNOWN);
		// A popout's window closes with the page that opened it, so a stored popout is docked again:
		// left in `popouts`, it would count as open with no window to show it in.
		let docked: LayoutConfig = { ...layout };
		delete docked.popouts;
		for (const id of layout.popouts ?? []) docked = openPanel(docked, id);
		return { status: 'ok', layout: docked };
	} catch (e) {
		return {
			status: 'unreadable',
			detail: `the stored layout is not one this workbench can show: ${e instanceof Error ? e.message : String(e)}`,
		};
	}
}
