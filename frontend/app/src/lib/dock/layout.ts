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

/** Every panel the workbench can show, in the order the panel picker lists them. */
export const PANELS = [
	{ id: 'results', title: 'Results', keywords: ['search', 'results', 'hits', 'thumbnails'] },
	{
		id: 'player',
		title: 'Player',
		keywords: ['player', 'media', 'image', 'video', 'audio', 'transcript', 'speakers'],
	},
	{ id: 'atlas', title: 'Atlas', keywords: ['atlas', 'map', 'projection', 'embedding'] },
	{ id: 'graph', title: 'Graph', keywords: ['graph', 'knowledge', 'entities', 'cypher'] },
	{ id: 'tree', title: 'Tree', keywords: ['tree', 'topics', 'treemap', 'hierarchy'] },
] as const satisfies readonly { id: DockPanel; title: string; keywords: readonly string[] }[];

export type PanelId = (typeof PANELS)[number]['id'];

/** The panels' names on a dataset shown as a plain table: the results and the player hold the table's
 *  rows and the row opened. */
const PLAIN_TITLES: Readonly<Record<string, string>> = { results: 'Rows', player: 'Row' };

/** A panel's name as the dock's tabs, its menu and the sidebar say it: a plain table's own where it has one. */
export const panelTitle = (id: string, plain: boolean): string =>
	(plain ? PLAIN_TITLES[id] : undefined) ?? PANELS.find((p) => p.id === id)?.title ?? id;

const PANEL_IDS: ReadonlySet<string> = new Set(PANELS.map((p) => p.id));

export function isPanelId(id: string): id is PanelId {
	return PANEL_IDS.has(id);
}

/** The views beside the results and the player, in the order a default layout tabs them. */
const VIEW_PANELS: readonly PanelId[] = ['atlas', 'graph', 'tree'];

/**
 * What a default layout is fitted to: the dataset's shape (`image` for still pages, `time` for audio and
 * video, `plain` for a table with no descriptor) and which view panels it can feed (`gates`, from
 * `pane-capabilities`).
 */
export interface LayoutFit {
	kind: 'image' | 'time' | 'plain';
	gates: PanelGates;
}

/** Every panel's gate open: the fit a layout is checked against when no dataset is in view. */
const EVERY_VIEW: LayoutFit = {
	kind: 'image',
	gates: { results: null, player: null, atlas: null, graph: null, tree: null },
};

const tabGroup = (tabs: Id[]): TabGroupConfig => ({
	tabs: tabs as TabGroupConfig['tabs'],
	activeTabIndex: 0,
});

/**
 * The arrangement a dataset opens with, before the person arranges it: only the panels the dataset can
 * feed, the views it declares tabbed together (the atlas in front) so none hides behind a menu.
 *
 * - A page corpus (`image`) sets the player in a full-height middle column, since a portrait page fitted
 *   into a short pane is drawn too small to read: the results on the left, the views on the right.
 * - A recording (`time`) gives the player most of the right-hand column, above the views, and the results
 *   the narrower left: a video's picture is what the reader looks at, and a player squeezed under the
 *   views draws it a thumbnail's size (measured at 1600x1000: a 358 px tall panel left the picture 13 %).
 *   The views keep a share the person drags back.
 * - A plain table opens its rows and the row opened, nothing else.
 *
 * Split points stay inside horizon-layout's minimums (a tenth of the width, a fifth of the height), or it
 * renders no dock.
 */
export function defaultLayout(fit: LayoutFit = EVERY_VIEW): LayoutConfig {
	const views = VIEW_PANELS.filter((id) => fit.gates[id] === null);
	if (fit.kind === 'plain') {
		return {
			root: {
				direction: 'horizontal',
				views: [tabGroup(['results']), tabGroup(['player'])],
				splitPoints: [0.6],
			},
		};
	}
	if (views.length === 0) {
		return {
			root: {
				direction: 'horizontal',
				views: [tabGroup(['results']), tabGroup(['player'])],
				splitPoints: [fit.kind === 'image' ? 0.42 : 0.4],
			},
		};
	}
	if (fit.kind === 'image') {
		return {
			root: {
				direction: 'horizontal',
				views: [tabGroup(['results']), tabGroup(['player']), tabGroup(views)],
				splitPoints: [0.32, 0.7],
			},
		};
	}
	return {
		root: {
			direction: 'horizontal',
			views: [
				tabGroup(['results']),
				{
					direction: 'vertical',
					views: [tabGroup(['player']), tabGroup(views)],
					splitPoints: [0.72],
				},
			],
			splitPoints: [0.4],
		},
	};
}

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
 * was used), or of the first group; an empty dock gets a group of its own.
 */
export function openPanel(config: LayoutConfig, id: Id, beside?: Id): LayoutConfig {
	if (openPanels(config).has(id)) return config;
	const { root } = config;
	if (root === undefined) return { ...config, root: { tabs: [id], activeTabIndex: 0 } };
	const target = groupOf(root, beside) ?? groupOf(root, undefined);
	return {
		...config,
		root: mapGroups(root, (group) =>
			group === target
				? { tabs: [...group.tabs, id] as TabGroupConfig['tabs'], activeTabIndex: group.tabs.length }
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

/** Maximize `id`, opening it first where it is closed; a popped-out panel is left in its window. */
export function maximizePanel(config: LayoutConfig, id: Id): LayoutConfig {
	// A popped-out panel already fills a window of its own, and the library shows no maximized view that is in one.
	if (config.popouts?.includes(id)) return config;
	const opened = openPanels(config).has(id) ? config : openPanel(config, id);
	return { ...opened, maximizedView: id };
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
 * (`homeOf`), since a popout's window closes with its page.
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

/** Home, given the layout as the dock holds it now with the panels in `out` popped out: `home` with any docked edit
 *  made since carried into it (the rule above). */
function carried(
	home: LayoutConfig | null,
	layout: LayoutConfig,
	out: readonly Id[],
): LayoutConfig {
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
	return dockedBeside(home, layout, out);
}

/** The arrangement with every popped-out panel docked where it stands in `home` (null while none is out): what is
 *  stored and saved as a view. */
export function homeOf(layout: LayoutConfig, home: LayoutConfig | null): LayoutConfig {
	const out = layout.popouts ?? [];
	return out.length === 0 ? layout : carried(home, layout, out);
}

/** Pop the docked `id` out into a window of its own: the layout the dock shows, and its home. */
export function popOut(
	layout: LayoutConfig,
	home: LayoutConfig | null,
	id: Id,
): { layout: LayoutConfig; home: LayoutConfig } {
	const now = homeOf(layout, home);
	return { layout: shown(now, [...(layout.popouts ?? []), id]), home: now };
}

/** The popped-out `id` docked again where it stands in `home`, its window closed (the library may already have dropped
 *  it from `popouts`): the layout the dock shows, and its home while others are out, else null. */
export function dockBack(
	layout: LayoutConfig,
	home: LayoutConfig | null,
	id: Id,
): { layout: LayoutConfig; home: LayoutConfig | null } {
	const rest = (layout.popouts ?? []).filter((p) => p !== id);
	const now = carried(home, layout, [...rest, id]);
	return rest.length === 0 ? { layout: now, home: null } : { layout: shown(now, rest), home: now };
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
