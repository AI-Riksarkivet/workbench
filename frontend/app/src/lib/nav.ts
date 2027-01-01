import {
	BookOpen,
	ClipboardCheck,
	Compass,
	Database,
	FolderKanban,
	PencilLine,
	Rows3,
	Settings,
	Tags,
	Upload,
} from '@lucide/svelte';
import type {
	IconComponent,
	PageNav,
	PageNavLeaf,
	PageNavRows,
	PageNavSwitcher,
} from '#lib/shell/nav-config.ts';
import type { Recent } from '#lib/shell/recents.ts';
import type { RailKind } from '#lib/shell/sidebar-memory.ts';
import { datasetName, datasetParts, inWords, toldApart } from './dataset-label.ts';
import { ANNOTATE, ANNOTATE_ABOUT, EXPLORE, EXPLORE_ABOUT } from './nav-names.ts';

/**
 * The app's one navigation: places a reader can go, and nothing else, on three levels. At the top the two halves of
 * the product, named for what the reader does there (`./nav-names.ts`); under them the switcher of the object that
 * half is about, a dataset or a project, naming the open one and offering those opened lately in this browser; under
 * it that object's panels (a dataset's, under what they are of) or screens (a project's), each with its own icon. The
 * pages the halves open keep the names of what they list, which the breadcrumb, the `h1` and the `<title>` say
 * (`PAGE_NAMES`).
 *
 * Pure: what it is built from is the address, what the open page told it (`DatasetRows`, `ProjectRows`) and the
 * places remembered (`#lib/shell/recents.ts`), so every branch is testable without a browser.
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
	/** Every panel the dock offers, under its menu's headings (`panelGroups`), with what it is for, its icon and why the
	 *  dataset cannot feed it (`panelGates`). */
	groups: readonly {
		title: string;
		panels: readonly {
			id: string;
			title: string;
			about: string;
			icon: IconComponent;
			unavailable: string | null;
			/** Whether the sidebar lists it (`isPlace`); "Go to…" finds every one. */
			place: boolean;
		}[];
	}[];
	/** The panels in front now: each tab group's active tab (`shownPanels`), so several are marked at once, each by
	 *  the quiet mark of one of several things current, never the fill of where the reader is. */
	shown: readonly string[];
	/** Bring a panel in front and give it the focus: a row whose panel is already in front moves the focus there. */
	reveal(panel: string): void;
	/** The dataset's address with `panel` brought in front, as the page writes its address
	 *  (`#lib/dock/link.ts`): a panel row's link. */
	panelQuery(panel: string): string;
}

/** A project page's screens, in the order the sidebar lists them: each one's `?tab=`, its name, what it is for and its
 *  icon. */
export const PROJECT_SCREENS = [
	{ id: 'items', title: 'Items', about: 'Every item, who has it and its state', icon: Rows3 },
	{ id: 'label', title: 'Label', about: 'Label many items at once, in a grid', icon: Tags },
	{
		id: 'browse',
		title: 'Browse',
		about: 'Look through the work without changing it',
		icon: BookOpen,
	},
	{
		id: 'review',
		title: 'Review',
		about: 'Accept submitted work or send it back',
		icon: ClipboardCheck,
	},
	{ id: 'settings', title: 'Settings', about: 'The project’s classes and rules', icon: Settings },
	{ id: 'publish', title: 'Publish', about: 'Write the finished labels out', icon: Upload },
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

/** The places the reader opened lately in this browser, most recent first (`#lib/shell/recents.ts`). */
export interface Recents {
	datasets: readonly Recent[];
	projects: readonly Recent[];
}

/** The kind of page a route is to the rail, which starts each its own way and remembers the reader's choice on each. */
export const railKind = (routeId: string | null): RailKind =>
	routeId === '/datasets/[id]'
		? 'dock'
		: routeId === '/projects/[project]/tasks/[task]'
			? 'canvas'
			: 'page';

const datasetPath = (id: string): string => `${DATASETS.path}/${encodeURIComponent(id)}`;
const projectPath = (id: string): string => `${PROJECTS.path}/${encodeURIComponent(id)}`;

/** The dataset's panels: each brings its panel in front, and one the dataset cannot feed is disabled with why. */
function panelRows(link: (path: string) => string, rows: DatasetRows): PageNavRows {
	const path = datasetPath(rows.dataset);
	return {
		label: 'Panels',
		groups: rows.groups.map(({ title, panels }) => ({
			label: title,
			items: panels.map((panel): PageNavLeaf => ({
				title: panel.title,
				about: panel.about,
				key: `panel:${panel.id}`,
				href: link(`${path}?${rows.panelQuery(panel.id)}`),
				onselect: () => rows.reveal(panel.id),
				// In front: the active tab of its group, so several are at once (`shown`).
				match: () => rows.shown.includes(panel.id),
				current: 'true',
				mark: 'quiet',
				icon: panel.icon,
				listed: panel.place,
				...(panel.unavailable === null ? {} : { unavailable: panel.unavailable }),
			})),
		})),
	};
}

/** The project's screens, as its page offers them; one the reader may not use is disabled with the page's reason. */
function screenRows(link: (path: string) => string, here: Here, rows: ProjectRows): PageNavRows {
	const path = projectPath(rows.project);
	const onPage = norm(here.pathname) === path;
	const tab = PROJECT_SCREENS.find((s) => s.id === here.search.get('tab'))?.id ?? 'items';
	const items = PROJECT_SCREENS.map((screen): PageNavLeaf => {
		const refused = screen.id === 'review' ? reviewRefusal(rows.permissions) : null;
		return {
			title: screen.title,
			about: screen.about,
			key: `screen:${screen.id}`,
			href: link(
				screen.id === 'items' ? path : `${path}?${new URLSearchParams({ tab: screen.id })}`,
			),
			match: () => onPage && tab === screen.id,
			icon: screen.icon,
			...(refused === null ? {} : { unavailable: refused }),
		};
	});
	return { label: 'Screens', groups: [{ label: 'Screens', items }] };
}

/** A dataset as the switcher names it: its name, beside it what tells it from another there of that name, else its
 *  source (a source's root is named by it), and its id the tooltip. */
function datasetNamed(
	id: string,
	apart: ReadonlyMap<string, string>,
): { name: string; detail?: string; title: string } {
	const { source, namespace } = datasetParts(id);
	const detail = apart.get(id) ?? (namespace === null || source === null ? null : inWords(source));
	return { name: datasetName(id), ...(detail === null ? {} : { detail }), title: id };
}

function datasetSwitcher(
	link: (path: string) => string,
	here: Here,
	recents: readonly Recent[],
): PageNavSwitcher {
	const ids = new Set([
		...(here.dataset === null ? [] : [here.dataset]),
		...recents.map((r) => r.id),
	]);
	const apart = toldApart([...ids].map((id) => ({ id, name: datasetName(id) })));
	return {
		label: 'Dataset',
		icon: Database,
		chosen: here.dataset === null ? null : datasetNamed(here.dataset, apart),
		placeholder: 'Choose a dataset',
		search: 'Search recent datasets',
		noun: { one: 'recent dataset', other: 'recent datasets' },
		recents: recents.map(({ id }) => ({
			key: id,
			...datasetNamed(id, apart),
			href: link(datasetPath(id)),
		})),
		empty: 'No recent datasets yet.',
		all: { title: 'All datasets', href: link(DATASETS.path) },
	};
}

function projectSwitcher(
	link: (path: string) => string,
	here: Here,
	project: ProjectRows | null,
	recents: readonly Recent[],
): PageNavSwitcher {
	// A project by its title: the open one's as its read answered, another's as it was when last opened, else its id.
	const name = (id: string): string =>
		project?.project === id ? project.name : (recents.find((r) => r.id === id)?.name ?? id);
	return {
		label: 'Project',
		icon: FolderKanban,
		chosen: here.project === null ? null : { name: name(here.project), title: here.project },
		placeholder: 'Choose a project',
		search: 'Search recent projects',
		noun: { one: 'recent project', other: 'recent projects' },
		recents: recents.map((r) => ({
			key: r.id,
			name: name(r.id),
			title: r.id,
			href: link(projectPath(r.id)),
		})),
		empty: 'No recent projects yet.',
		all: { title: 'All projects', href: link(PROJECTS.path) },
	};
}

/** One half of the product: current while the reader is in it, `page` on its list itself. */
function half(
	link: (path: string) => string,
	here: Here,
	title: string,
	about: string,
	path: string,
	icon: IconComponent,
): PageNavLeaf {
	return {
		title,
		about,
		href: link(path),
		match: seg(path),
		current: norm(here.pathname) === path ? 'page' : 'true',
		icon,
	};
}

/** The sidebar, its hrefs made by `link` (which resolves a path and carries the reader's project). */
export function appSidebar(
	link: (path: string) => string,
	here: Here,
	inside: { dataset?: DatasetRows | null; project?: ProjectRows | null; recents?: Recents } = {},
): PageNav {
	const dataset =
		here.dataset !== null && inside.dataset?.dataset === here.dataset ? inside.dataset : null;
	const project =
		here.project !== null && inside.project?.project === here.project ? inside.project : null;
	const recents = inside.recents ?? { datasets: [], projects: [] };
	const halves = {
		label: `${EXPLORE} or ${ANNOTATE}`,
		items: [
			half(link, here, EXPLORE, EXPLORE_ABOUT, DATASETS.path, Compass),
			half(link, here, ANNOTATE, ANNOTATE_ABOUT, PROJECTS.path, PencilLine),
		],
	};
	if (seg(DATASETS.path)(here.pathname))
		return {
			halves,
			switcher: datasetSwitcher(link, here, recents.datasets),
			rows: dataset ? panelRows(link, dataset) : null,
		};
	if (seg(PROJECTS.path)(here.pathname))
		return {
			halves,
			switcher: projectSwitcher(link, here, project, recents.projects),
			rows: project ? screenRows(link, here, project) : null,
		};
	return { halves, switcher: null, rows: null };
}

/** Every path that is a page of its own, with the name of what it lists, for the breadcrumb. */
export const PAGE_NAMES: ReadonlyMap<string, string> = new Map([
	[DATASETS.path, DATASETS.title],
	[PROJECTS.path, PROJECTS.title],
]);

/** The `<title>` of a page named `name`. */
export const titleOf = (...names: string[]): string => [...names, 'workbench'].join(' · ');
