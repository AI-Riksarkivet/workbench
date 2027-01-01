import { describe, expect, it, vi } from 'vitest';
import { ListTree, LayoutList, Map as MapIcon } from '@lucide/svelte';
import { appSidebar, railKind, type DatasetRows, type Here } from './nav.ts';
import { DATA, HOME, WORK } from './nav-names.ts';
import { currentOf, type PageNavLeaf } from '#lib/shell/nav-config.ts';

/** The app's link with no base path: the path as given, the reader's project after it. */
const link = (path: string): string => {
	const url = new URL(path, 'http://app.invalid');
	url.searchParams.set('project', 'p1');
	return `${url.pathname}${url.search}`;
};

const here = (address: string, at: Partial<Pick<Here, 'dataset' | 'project'>> = {}): Here => {
	const url = new URL(address, 'http://app.invalid');
	return {
		pathname: url.pathname,
		search: url.searchParams,
		dataset: at.dataset ?? null,
		project: at.project ?? null,
	};
};

const dataset = (over: Partial<DatasetRows> = {}): DatasetRows => ({
	dataset: 'lake~acme$letters',
	groups: [
		{
			title: 'All items',
			panels: [
				{
					id: 'results',
					title: 'Results',
					about: 'a list',
					icon: LayoutList,
					unavailable: null,
					place: true,
				},
				{
					id: 'atlas',
					title: 'Atlas',
					about: 'a map',
					icon: MapIcon,
					unavailable: null,
					place: true,
				},
			],
		},
		{
			title: 'Selected item',
			panels: [
				{
					id: 'tree',
					title: 'Tree',
					about: 'a tree',
					icon: ListTree,
					unavailable: 'this dataset declares no topic tree',
					place: false,
				},
			],
		},
	],
	shown: ['results'],
	reveal: vi.fn(),
	panelQuery: (panel) => `q=salt&panel=results&panel=${panel}`,
	...over,
});

const rows = (nav: ReturnType<typeof appSidebar>): PageNavLeaf[] =>
	nav.rows?.groups.flatMap(({ items }) => items) ?? [];
const row = (nav: ReturnType<typeof appSidebar>, key: string): PageNavLeaf => {
	const found = rows(nav).find((leaf) => leaf.key === key);
	if (!found) throw new Error(`no row ${key}`);
	return found;
};

describe('the sidebar on a page of its own', () => {
	it('has three places, the one the page is in current: on its own page, and below it', () => {
		const currentAt = (path: string) =>
			appSidebar(link, here(path)).places.map((leaf) => currentOf(leaf, path));
		const { places } = appSidebar(link, here('/datasets'));
		expect(places.map((leaf) => [leaf.title, leaf.href])).toEqual([
			[HOME, '/?project=p1'],
			[DATA, '/datasets?project=p1'],
			[WORK, '/projects?project=p1'],
		]);
		expect(currentAt('/')).toEqual(['page', undefined, undefined]);
		expect(currentAt('/datasets')).toEqual([undefined, 'page', undefined]);
		expect(currentAt('/projects/p1/tasks/t1')).toEqual([undefined, undefined, 'true']);
	});

	it('offers the switcher of the place with nothing chosen, the recents and the whole list, and no rows', () => {
		const nav = appSidebar(link, here('/datasets'), {
			recents: {
				datasets: [
					{ id: 'lake~acme$maps', name: 'Maps' },
					{ id: 'scans~', name: 'Scans' },
				],
				projects: [],
			},
		});
		expect(nav.rows).toBeNull();
		expect(nav.switcher?.chosen).toBeNull();
		expect(nav.switcher?.recents.map((p) => [p.name, p.detail, p.title, p.href])).toEqual([
			['Maps', 'Lake', 'lake~acme$maps', '/datasets/lake~acme%24maps?project=p1'],
			// A source's root is called by its source, which is then not said beside it again.
			['Scans', undefined, 'scans~', '/datasets/scans~?project=p1'],
		]);
		expect(nav.switcher?.all).toEqual({ title: 'All datasets', href: '/datasets?project=p1' });
		expect(appSidebar(link, here('/elsewhere')).switcher).toBeNull();
	});
});

describe('the sidebar inside a dataset', () => {
	const at = here('/datasets/lake~acme%24letters?q=salt&panel=results&max=results&view=s1', {
		dataset: 'lake~acme$letters',
	});

	it('names the dataset in the switcher, its id the tooltip', () => {
		expect(appSidebar(link, at, { dataset: dataset() }).switcher?.chosen).toEqual({
			name: 'Letters',
			detail: 'Lake',
			title: 'lake~acme$letters',
		});
	});

	it('tells the open dataset from another opened lately that has its name, by the namespace above each', () => {
		const { switcher } = appSidebar(link, at, {
			dataset: dataset(),
			recents: { datasets: [{ id: 'lake~old$letters', name: 'Letters' }], projects: [] },
		});
		expect(switcher?.chosen).toMatchObject({ name: 'Letters', detail: 'Acme' });
		expect(switcher?.recents).toMatchObject([{ name: 'Letters', detail: 'Old' }]);
	});

	it('lists its panels under what they are of, each one brought in front by its link and by a click, those in front marked quietly', () => {
		const rails = dataset();
		const nav = appSidebar(link, at, { dataset: rails });
		expect(nav.rows?.label).toBe('Panels');
		expect(
			nav.rows?.groups.map(({ label, items }) => [label, items.map(({ title }) => title)]),
		).toEqual([
			['All items', ['Results', 'Atlas']],
			['Selected item', ['Tree']],
		]);
		const atlas = row(nav, 'panel:atlas');
		// The address the page writes with the panel in front.
		expect(atlas.href).toBe(
			'/datasets/lake~acme%24letters?q=salt&panel=results&panel=atlas&project=p1',
		);
		atlas.onselect?.();
		expect(rails.reveal).toHaveBeenCalledWith('atlas');
		expect(row(nav, 'panel:results').match('')).toBe(true);
		expect(atlas.match('')).toBe(false);
		// Several panels are in front at once: each is current, by the quiet mark, never the fill of where one is.
		expect(row(nav, 'panel:results')).toMatchObject({ current: 'true', mark: 'quiet' });
	});

	it('shows a panel the dataset cannot feed disabled with the dock’s own reason', () => {
		const nav = appSidebar(link, at, { dataset: dataset() });
		expect(row(nav, 'panel:tree').unavailable).toBe('this dataset declares no topic tree');
		expect(row(nav, 'panel:atlas').unavailable).toBeUndefined();
	});

	it('lists nothing for a dataset page that is not the one in the address', () => {
		const nav = appSidebar(link, here('/datasets/other', { dataset: 'other' }), {
			dataset: dataset(),
		});
		expect(rows(nav)).toEqual([]);
	});
});

describe('the sidebar inside a project', () => {
	const project = { project: 'sorting', name: 'Sorting', permissions: ['can_annotate'] };

	it('lists the project’s screens, its items one of them whichever way they are looked at', () => {
		const nav = appSidebar(link, here('/projects/sorting?tab=browse', { project: 'sorting' }), {
			project,
		});
		const screens = rows(nav);
		expect(nav.rows?.label).toBe('Screens');
		expect(screens.map((leaf) => [leaf.title, leaf.href])).toEqual([
			['Items', '/projects/sorting?project=p1'],
			['Settings', '/projects/sorting?tab=settings&project=p1'],
			['Publish', '/projects/sorting?tab=publish&project=p1'],
		]);
		expect(new Set(screens.map((leaf) => leaf.icon)).size).toBe(screens.length);
		expect(screens.filter((leaf) => leaf.match('')).map((leaf) => leaf.title)).toEqual(['Items']);
	});

	it('names the project by its title once read, else as last opened, else by its id', () => {
		const at = here('/projects/sorting', { project: 'sorting' });
		const recents = { datasets: [], projects: [{ id: 'sorting', name: 'Old title' }] };
		expect(appSidebar(link, at, { project, recents }).switcher?.chosen?.name).toBe('Sorting');
		expect(appSidebar(link, at, { recents }).switcher?.chosen?.name).toBe('Old title');
		expect(appSidebar(link, at).switcher?.chosen).toEqual({ name: 'sorting', title: 'sorting' });
	});
});

describe('the kind of page a route is to the rail', () => {
	it.each([
		['/datasets/[id]', 'dock'],
		['/projects/[project]/tasks/[task]', 'canvas'],
		['/datasets', 'page'],
		['/projects/[project]', 'page'],
		[null, 'page'],
	])('%s: %s', (route, kind) => {
		expect(railKind(route)).toBe(kind);
	});
});
