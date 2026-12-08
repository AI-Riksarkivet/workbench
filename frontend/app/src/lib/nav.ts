import { Bookmark, ClipboardList, FileText, Inbox, PanelsTopLeft, Telescope } from '@lucide/svelte';
import type { PageNav, PageNavAction, PageNavLeaf } from '#lib/shell/nav-config.ts';
import { EXPLORE, ANNOTATE } from './nav-names.ts';

/**
 * The app's one navigation: every page, in one sidebar, on every page, following where the reader is. Its two rows
 * say what the reader does (`./nav-names.ts`); the pages they open keep the names of what they list, which the
 * breadcrumb, the `h1` and the `<title>` say (`PAGE_NAMES`). Inside a dataset the Explore row lists that dataset's
 * panels, its saved views and the way to send its rows to a project; inside a project the Annotate row lists the
 * project's screens. One level of rows under a row, never more.
 *
 * Pure: what it is built from is the address and what the open page told it (`DatasetRows`, `ProjectRows`), so every
 * branch is testable without a browser.
 */

/** Drop a single trailing slash (except on root `/`), so a match is trailing-slash-robust. */
const norm = (p: string): string => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);

/** Active when the path is `href` or below it. */
const seg =
	(href: string) =>
	(p: string): boolean =>
		norm(p) === href || norm(p).startsWith(`${href}/`);

const DATASETS = { title: 'Datasets', path: '/datasets' } as const;
const PROJECTS = { title: 'Projects', path: '/projects' } as const;

/** Where the reader is: the address (as the page last wrote it) and the dataset or project its path names. */
export interface Here {
	pathname: string;
	search: Pick<URLSearchParams, 'get' | 'toString'>;
	dataset: string | null;
	project: string | null;
}

/** What the open dataset page tells the sidebar (`#lib/dock/dock-rail.svelte.ts`). */
export interface DatasetRows {
	dataset: string;
	/** Every panel the dock offers, in its menu's order, with why the dataset cannot feed it (`panelGates`). */
	panels: readonly { id: string; title: string; unavailable: string | null }[];
	/** The panels shown now. */
	shown: readonly string[];
	/** The saved views: those kept in this browser, then the reader's shared ones. */
	views: readonly { id: string; name: string; shared: boolean; isDefault: boolean }[];
	activeView: string | null;
	/** Whether a view may be shared here (a service keeps shared views). */
	canShare: boolean;
	/** A write to the views is in flight: their actions wait. */
	busy: boolean;
	/** Why the dataset's rows cannot be sent to a project (`sendGate`), or null. */
	send: string | null;
	/** The row that opens the dataset's description (to describe a plain table, edit a person's description, or read
	 *  one its pipeline or the deployment gives), titled for what it does, with why the reader may not use it (the
	 *  annotator's refusal); null while the page has no facts. */
	describe: { title: string; unavailable: string | null } | null;
	/** Open the dataset's description, as the page's own button does. */
	askDescribe(): void;
	/** Bring a panel in front, as the dock's own menu does. */
	reveal(panel: string): void;
	/** Apply a saved view. */
	openView(id: string): void;
	/** A view's own actions, each acting on that view alone: what is on screen is left as it is. */
	toggleDefault(id: string): void;
	share(id: string): void;
	copyLink(id: string): void;
	stopSharing(id: string): void;
	remove(id: string): void;
	/** The dataset's address with `panel` brought in front, as the page writes its address
	 *  (`#lib/dock/link.ts`): a panel row's link. */
	panelQuery(panel: string): string;
	/** Do what the Results panel's "Send to a project" does. */
	askSend(): void;
}

/** A project page's screens, in the order its tabs and the sidebar list them: each one's `?tab=` and its name. */
export const PROJECT_SCREENS = [
	{ id: 'items', title: 'Items' },
	{ id: 'label', title: 'Label' },
	{ id: 'browse', title: 'Browse' },
	{ id: 'review', title: 'Review' },
	{ id: 'settings', title: 'Settings' },
	{ id: 'publish', title: 'Publish' },
] as const;
export type ProjectScreen = (typeof PROJECT_SCREENS)[number]['id'];

/** Why the Review screen holds nothing for this reader, or null when it is theirs: it lists the work waiting for a
 *  reviewer, so a reader without `can_review` is shown only this. */
export function reviewRefusal(permissions: readonly string[]): string | null {
	return permissions.includes('can_review')
		? null
		: "Reviewing is for this project's reviewers and managers.";
}

/** What the sidebar knows of the open project: its read, and what the reader may do on it. */
export interface ProjectRows {
	project: string;
	name: string;
	permissions: readonly string[];
}

/** The pages whose content is a canvas the reader works on (a dataset's dock, a task): the rail starts as icons. */
export const isCanvas = (routeId: string | null): boolean =>
	routeId === '/datasets/[id]' || routeId === '/projects/[project]/tasks/[task]';

const datasetPath = (id: string): string => `${DATASETS.path}/${encodeURIComponent(id)}`;

/** The dataset's rows: each panel, each saved view, and the send. */
function datasetRows(link: (path: string) => string, rows: DatasetRows): PageNavLeaf[] {
	const path = datasetPath(rows.dataset);
	const panelHref = (id: string): string => link(`${path}?${rows.panelQuery(id)}`);
	const panels = rows.panels.map((panel): PageNavLeaf => ({
		title: panel.title,
		key: `panel:${panel.id}`,
		section: 'Panels',
		href: panelHref(panel.id),
		onselect: () => rows.reveal(panel.id),
		match: () => rows.shown.includes(panel.id),
		current: 'true',
		icon: PanelsTopLeft,
		...(panel.unavailable === null ? {} : { unavailable: panel.unavailable }),
	}));
	const views = rows.views.map((view): PageNavLeaf => ({
		title: view.name,
		key: `view:${view.id}`,
		section: 'Saved views',
		// A shared view has a link that opens it for anyone who may read the dataset; one kept in this browser
		// has none.
		...(view.shared
			? { href: link(`${path}?${new URLSearchParams({ view: view.id })}`), tag: 'shared' }
			: {}),
		onselect: () => rows.openView(view.id),
		match: () => rows.activeView === view.id,
		current: 'true',
		icon: Bookmark,
		actions: viewActions(rows, view),
		actionsLabel: view.shared ? `Actions for ${view.name}, shared` : `Actions for ${view.name}`,
	}));
	const send: PageNavLeaf = {
		title: 'Send to a project',
		key: 'send',
		// The way from this dataset into the Annotate row's projects: headed by that row's own word, so the two read
		// as one path and rename together.
		section: ANNOTATE,
		onselect: () => rows.askSend(),
		match: () => false,
		icon: Inbox,
		...(rows.send === null ? {} : { unavailable: rows.send }),
	};
	const describe: PageNavLeaf[] =
		rows.describe === null
			? []
			: [
					{
						title: rows.describe.title,
						key: 'describe',
						section: 'Description',
						onselect: () => rows.askDescribe(),
						match: () => false,
						icon: FileText,
						...(rows.describe.unavailable === null
							? {}
							: { unavailable: rows.describe.unavailable }),
					},
				];
	return [...panels, ...views, ...describe, send];
}

/** What may be done to one saved view without applying it: one kept here is made the default, shared or deleted; a
 *  shared one gives its link or stops being shared. */
function viewActions(rows: DatasetRows, view: DatasetRows['views'][number]): PageNavAction[] {
	const busy = rows.busy;
	if (view.shared)
		return [
			{
				title: 'Copy the link',
				label: `Copy the link to ${view.name}`,
				onselect: () => rows.copyLink(view.id),
			},
			{
				title: 'Stop sharing',
				label: `Stop sharing ${view.name}`,
				onselect: () => rows.stopSharing(view.id),
				disabled: busy,
			},
		];
	return [
		{
			title: 'The default view',
			label: `${view.name}: the default view`,
			onselect: () => rows.toggleDefault(view.id),
			pressed: view.isDefault,
			disabled: busy,
		},
		...(rows.canShare
			? [
					{
						title: 'Share',
						label: `Share ${view.name}`,
						onselect: () => rows.share(view.id),
						disabled: busy,
					},
				]
			: []),
		{
			title: 'Delete',
			label: `Delete ${view.name}`,
			onselect: () => rows.remove(view.id),
			disabled: busy,
		},
	];
}

/** The project's screens, as its page offers them; one the reader may not use is disabled with the page's reason. */
function projectRows(link: (path: string) => string, here: Here, rows: ProjectRows): PageNavLeaf[] {
	const path = `${PROJECTS.path}/${encodeURIComponent(rows.project)}`;
	const onPage = norm(here.pathname) === path;
	const tab = PROJECT_SCREENS.find((s) => s.id === here.search.get('tab'))?.id ?? 'items';
	return PROJECT_SCREENS.map((screen): PageNavLeaf => {
		const refused = screen.id === 'review' ? reviewRefusal(rows.permissions) : null;
		return {
			title: screen.title,
			key: `screen:${screen.id}`,
			href: link(
				screen.id === 'items' ? path : `${path}?${new URLSearchParams({ tab: screen.id })}`,
			),
			match: () => onPage && tab === screen.id,
			...(refused === null ? {} : { unavailable: refused }),
		};
	});
}

/** The sidebar, its hrefs made by `link` (which resolves a path and carries the reader's project). */
export function appSidebar(
	link: (path: string) => string,
	here: Here,
	inside: { dataset?: DatasetRows | null; project?: ProjectRows | null } = {},
): PageNav {
	const dataset =
		here.dataset !== null && inside.dataset?.dataset === here.dataset ? inside.dataset : null;
	const project =
		here.project !== null && inside.project?.project === here.project ? inside.project : null;
	const explore: PageNavLeaf = {
		title: EXPLORE,
		href: link(DATASETS.path),
		match: seg(DATASETS.path),
		icon: Telescope,
		...(dataset
			? {
					children: datasetRows(link, dataset),
					childrenLabel: `The dataset ${dataset.dataset}`,
				}
			: {}),
	};
	const label: PageNavLeaf = {
		title: ANNOTATE,
		href: link(PROJECTS.path),
		match: seg(PROJECTS.path),
		icon: ClipboardList,
		...(project
			? { children: projectRows(link, here, project), childrenLabel: `The project ${project.name}` }
			: {}),
	};
	return { groups: [{ items: [explore, label] }] };
}

/** Every path that is a page of its own, with the name of what it lists, for the breadcrumb. */
export const PAGE_NAMES: ReadonlyMap<string, string> = new Map([
	[DATASETS.path, DATASETS.title],
	[PROJECTS.path, PROJECTS.title],
]);

/** The `<title>` of a page named `name`. */
export const titleOf = (...names: string[]): string => [...names, 'workbench'].join(' · ');
