import { describe, expect, it, vi } from 'vitest';
import { appSidebar, isCanvas, type DatasetRows, type Here } from './nav.ts';
import { EXPLORE, ANNOTATE } from './nav-names.ts';
import type { PageNavLeaf } from '#lib/shell/nav-config.ts';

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
	panels: [
		{ id: 'results', title: 'Results', unavailable: null },
		{ id: 'atlas', title: 'Atlas', unavailable: null },
		{ id: 'tree', title: 'Tree', unavailable: 'this dataset declares no topic tree' },
	],
	shown: ['results'],
	views: [
		{ id: 'v1', name: 'Harbour', shared: false, isDefault: true },
		{ id: 'v2', name: 'Coast', shared: false, isDefault: false },
		{ id: 's1', name: 'Salt', shared: true, isDefault: false },
	],
	activeView: 'v1',
	canShare: true,
	busy: false,
	send: null,
	describe: null,
	askDescribe: vi.fn(),
	reveal: vi.fn(),
	openView: vi.fn(),
	askSend: vi.fn(),
	toggleDefault: vi.fn(),
	share: vi.fn(),
	copyLink: vi.fn(),
	stopSharing: vi.fn(),
	remove: vi.fn(),
	panelQuery: (panel) => `q=salt&panel=results&panel=${panel}`,
	...over,
});

const top = (nav: ReturnType<typeof appSidebar>): PageNavLeaf[] => nav.groups[0]!.items;
const rows = (nav: ReturnType<typeof appSidebar>, title: string): PageNavLeaf[] =>
	top(nav).find((leaf) => leaf.title === title)?.children ?? [];
const row = (nav: ReturnType<typeof appSidebar>, title: string, key: string): PageNavLeaf => {
	const found = rows(nav, title).find((leaf) => leaf.key === key);
	if (!found) throw new Error(`no row ${key}`);
	return found;
};

describe('the sidebar on a page of its own', () => {
	it('names the two pages by what the reader does there, with no rows under them', () => {
		const nav = appSidebar(link, here('/datasets'));
		expect(top(nav).map((leaf) => [leaf.title, leaf.href, leaf.children])).toEqual([
			[EXPLORE, '/datasets?project=p1', undefined],
			[ANNOTATE, '/projects?project=p1', undefined],
		]);
		expect(top(nav)[0]!.match('/datasets/x')).toBe(true);
		expect(top(nav)[1]!.match('/datasets/x')).toBe(false);
	});
});

describe('the sidebar inside a dataset', () => {
	const at = here('/datasets/lake~acme%24letters?q=salt&panel=results&max=results&view=s1', {
		dataset: 'lake~acme$letters',
	});

	it('lists its panels, each one brought in front by its link and by a click', () => {
		const rails = dataset();
		const nav = appSidebar(link, at, { dataset: rails });
		const atlas = row(nav, EXPLORE, 'panel:atlas');
		// The address the page writes with the panel in front.
		expect(atlas.href).toBe(
			'/datasets/lake~acme%24letters?q=salt&panel=results&panel=atlas&project=p1',
		);
		atlas.onselect?.();
		expect(rails.reveal).toHaveBeenCalledWith('atlas');
		expect(row(nav, EXPLORE, 'panel:results').match('')).toBe(true);
		expect(atlas.match('')).toBe(false);
	});

	it('shows a panel the dataset cannot feed disabled with the dock’s own reason', () => {
		const nav = appSidebar(link, at, { dataset: dataset() });
		expect(row(nav, EXPLORE, 'panel:tree').unavailable).toBe('this dataset declares no topic tree');
		expect(row(nav, EXPLORE, 'panel:atlas').unavailable).toBeUndefined();
	});

	it('lists its saved views, the active one marked, a shared one by its link', () => {
		const rails = dataset();
		const nav = appSidebar(link, at, { dataset: rails });
		const kept = row(nav, EXPLORE, 'view:v1');
		const shared = row(nav, EXPLORE, 'view:s1');
		expect([kept.title, kept.href, kept.match('')]).toEqual(['Harbour', undefined, true]);
		expect([shared.title, shared.tag, shared.href, shared.match('')]).toEqual([
			'Salt',
			'shared',
			'/datasets/lake~acme%24letters?view=s1&project=p1',
			false,
		]);
		shared.onselect?.();
		expect(rails.openView).toHaveBeenCalledWith('s1');
	});

	it('acts on any saved view from its row without applying it, each act naming its view', () => {
		const rails = dataset();
		const nav = appSidebar(link, at, { dataset: rails });
		const coast = row(nav, EXPLORE, 'view:v2');
		expect(coast.actionsLabel).toBe('Actions for Coast');
		expect(coast.actions?.map((a) => [a.label, a.pressed])).toEqual([
			['Coast: the default view', false],
			['Share Coast', undefined],
			['Delete Coast', undefined],
		]);
		coast.actions?.[2]?.onselect();
		expect(rails.remove).toHaveBeenCalledWith('v2');
		expect(rails.openView).not.toHaveBeenCalled();
		expect(row(nav, EXPLORE, 'view:v1').actions?.[0]?.pressed).toBe(true);
		const salt = row(nav, EXPLORE, 'view:s1');
		expect([salt.actionsLabel, salt.actions?.map((a) => a.label)]).toEqual([
			'Actions for Salt, shared',
			['Copy the link to Salt', 'Stop sharing Salt'],
		]);
		// Where no service keeps shared views there is nothing to share, and a write in flight holds every act back.
		const quiet = appSidebar(link, at, { dataset: dataset({ canShare: false, busy: true }) });
		const held = row(quiet, EXPLORE, 'view:v2').actions ?? [];
		expect(held.map((a) => [a.title, a.disabled])).toEqual([
			['The default view', true],
			['Delete', true],
		]);
	});

	it('offers to send its rows to a project, or says why it cannot', () => {
		const rails = dataset();
		const send = row(appSidebar(link, at, { dataset: rails }), EXPLORE, 'send');
		expect(send.unavailable).toBeUndefined();
		send.onselect?.();
		expect(rails.askSend).toHaveBeenCalledOnce();
		const refused = dataset({ send: 'this source is read-only' });
		expect(row(appSidebar(link, at, { dataset: refused }), EXPLORE, 'send').unavailable).toBe(
			'this source is read-only',
		);
	});

	it('lists nothing for a dataset page that is not the one in the address', () => {
		const nav = appSidebar(link, here('/datasets/other', { dataset: 'other' }), {
			dataset: dataset(),
		});
		expect(rows(nav, EXPLORE)).toEqual([]);
	});
});

describe('the sidebar inside a project', () => {
	const project = { project: 'sorting', name: 'Sorting', permissions: ['can_annotate'] };

	it('lists the project’s screens, the one in the address marked', () => {
		const nav = appSidebar(link, here('/projects/sorting?tab=browse', { project: 'sorting' }), {
			project,
		});
		const screens = rows(nav, ANNOTATE);
		expect(screens.map((leaf) => [leaf.title, leaf.href])).toEqual([
			['Items', '/projects/sorting?project=p1'],
			['Label', '/projects/sorting?tab=label&project=p1'],
			['Browse', '/projects/sorting?tab=browse&project=p1'],
			['Review', '/projects/sorting?tab=review&project=p1'],
			['Settings', '/projects/sorting?tab=settings&project=p1'],
			['Publish', '/projects/sorting?tab=publish&project=p1'],
		]);
		expect(screens.filter((leaf) => leaf.match('')).map((leaf) => leaf.title)).toEqual(['Browse']);
	});

	it('shows Review disabled with the page’s own reason to a reader who does not review', () => {
		const at = here('/projects/sorting/tasks/t1', { project: 'sorting' });
		const annotator = row(appSidebar(link, at, { project }), ANNOTATE, 'screen:review');
		expect(annotator.unavailable).toBe("Reviewing is for this project's reviewers and managers.");
		const reviewer = { ...project, permissions: ['can_annotate', 'can_review'] };
		expect(
			row(appSidebar(link, at, { project: reviewer }), ANNOTATE, 'screen:review').unavailable,
		).toBe(undefined);
		// On a task's canvas no screen is the one shown.
		expect(rows(appSidebar(link, at, { project }), ANNOTATE).some((leaf) => leaf.match(''))).toBe(
			false,
		);
	});
});

describe('a canvas page', () => {
	it.each([
		['/datasets/[id]', true],
		['/projects/[project]/tasks/[task]', true],
		['/datasets', false],
		['/projects/[project]', false],
		[null, false],
	])('%s is a canvas: %s', (route, canvas) => {
		expect(isCanvas(route)).toBe(canvas);
	});
});
