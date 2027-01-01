import type { Locator, Page } from '@playwright/test';
import type { MockIdentity } from './mock-oidc';
import { AFTER_THE_WAIT_MS, adapterAnswersLate } from './adapter';
import { emulateOpenerWithoutFrames, popOut, whileOpenerRendersNothing } from './popout';
import { EDGE } from './ports';
import { dockGroups, footer, groupsAsDrawn, shown, toolbar } from './panel';
import { expect as baseExpect, test, callsOf, person, signIn } from './session';
import { newView, pickerOf, sharedLink } from './view-picker';

// A dataset's views as panels of its one dock, the atlas, the graph and the tree, in a browser whose GPU adapter answers
// with none only after the app has started (`adapterAnswersLate`): the panels that draw with WebGPU refuse plainly and
// fetch nothing they cannot draw, and everything that does not draw still works. `webgpu.spec.ts` runs the renderers.

/** Make one viewer door fail, answer that nothing is built there, answer slowly, or (the graph's status) answer a
 *  graph built from part of its tables, for this person only. */
async function fault(
	page: Page,
	who: MockIdentity,
	path: string,
	kind: 'fail' | 'unbuilt' | 'slow' | 'sampled' | 'clear',
) {
	const params = new URLSearchParams({ sub: who.sub, path, kind });
	await page.request.post(`${EDGE}/api/viewer/__fault?${params}`);
}

const results = (page: Page) => page.getByRole('list', { name: 'Search results' });
const tab = (page: Page, name: string) => page.getByRole('tab', { name: new RegExp(`^${name}`) });

// Every page load waits past the app's wait for the adapter, so an assertion here waits up to 10 s.
const expect = baseExpect.configure({ timeout: 10_000 });

test.beforeEach(async ({ page }) => {
	test.slow();
	await adapterAnswersLate(page, AFTER_THE_WAIT_MS, true);
});

test('the dock is the one way to every view: its menu opens a panel, and lists one the dataset cannot feed with why', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	// A dataset that declares no view opens with its results alone.
	await page.goto('/datasets/lake~acme%24notes');
	await expect(page.getByRole('region', { name: 'Results' })).toBeVisible();
	await expect(page.getByRole('tab')).toHaveCount(1);

	await page.getByRole('button', { name: 'Open a panel' }).first().click();
	const graph = page.getByRole('menuitem', { name: /^Graph/ });
	await expect(graph).toHaveAccessibleDescription('this dataset declares no knowledge graph');
	await expect(page.getByRole('menuitem', { name: /^Tree/ })).toHaveAccessibleDescription(
		'this dataset declares no topic hierarchy',
	);
	// A pointer on it opens nothing: the reason is what it gives.
	await graph.click({ force: true });
	await expect(page.getByRole('tab')).toHaveCount(1);
	// Each stands under what it is of, its name the panel's alone, and says what it is for; what was loaded ends the
	// menu, and sending to a project is no item of it (a panel's footer sends).
	const under = (heading: string) =>
		page.getByRole('menu').getByRole('group', { name: heading }).getByRole('menuitem');
	await expect(under('All items').first()).toHaveAccessibleName('Results');
	await expect(under('Selected item').last()).toHaveAccessibleName('Similar');
	const loads = under('Tables').last();
	await expect(loads).toHaveAccessibleName('Load times');
	await expect(loads).toHaveAccessibleDescription(
		'What was loaded to show this, and how long it took',
	);
	await expect(page.getByRole('menuitem', { name: /Send/ })).toHaveCount(0);
	// The keyboard reaches one that cannot be opened like any other, and one Escape closes the menu.
	await page.keyboard.press('End');
	await expect(loads).toBeFocused();
	for (const name of ['Schema', 'Query', 'Similar']) {
		await page.keyboard.press('ArrowUp');
		await expect(page.getByRole('menuitem', { name, exact: true })).toBeFocused();
	}
	await expect(page.getByRole('menuitem', { name: 'Similar', exact: true })).toHaveAttribute(
		'aria-disabled',
		'true',
	);
	await page.keyboard.press('Escape');
	await expect(page.getByRole('menu')).toHaveCount(0);

	// A dataset that declares them lists them, and a closed one opens from the menu.
	await page.goto('/datasets/lake~acme%24letters');
	await expect(tab(page, 'Graph')).toBeVisible();
	await page.getByRole('button', { name: 'Close Graph' }).click();
	await expect(tab(page, 'Graph')).toHaveCount(0);
	await page.getByRole('button', { name: 'Open a panel' }).first().click();
	await page.getByRole('menuitem', { name: /^Graph/ }).click();
	await expect(tab(page, 'Graph')).toHaveAttribute('aria-selected', 'true');
	await expect(page.getByRole('combobox', { name: 'Search entities' })).toBeVisible();
});

test('a saved link to a view lands on the dock with that panel in front, or with its reason where none can be drawn', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets/lake~acme%24letters/tree?project=acme&table=chunks#notes');
	await expect(page).toHaveURL(
		/^[^?]*\/datasets\/lake~acme%24letters\?project=acme&table=chunks&[^#]*#notes$/,
	);
	await expect(page).toHaveTitle('Letters · Datasets · workbench');
	await expect(tab(page, 'Tree')).toHaveAttribute('aria-selected', 'true');
	await expect(page.getByRole('button', { name: /^Collections — 4 rows/ })).toBeVisible();

	await page.goto('/datasets/lake~acme%24notes/graph');
	await expect(tab(page, 'Graph')).toHaveAttribute('aria-selected', 'true');
	await expect(page.getByRole('region', { name: 'No graph here' })).toContainText(
		'This dataset declares no knowledge graph.',
	);
});

test('a maximized atlas refuses plainly without WebGPU and downloads no points', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters?project=acme&max=atlas');

	await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible();
	await expect(page.getByText('WebGPU is required (no GPU adapter available)')).toBeVisible();
	// Nothing is chosen, so no part of the panel waits for it.
	for (const pane of ['Player', 'Selection'])
		await expect(page.getByRole('region', { name: pane })).toHaveCount(0);
	// Only the space the dataset declares is asked about.
	const asked = async (path: string) =>
		(await callsOf(page, who)).filter((call) => call.path.startsWith(path));
	await expect.poll(async () => (await asked('/api/atlas/status')).length).toBeGreaterThan(0);
	for (const call of await asked('/api/atlas/status')) expect(call.query).toContain('space=umap');
	expect(await asked('/api/atlas/points')).toEqual([]);
});

test('picking an entity lists the rows that mention it, by a link, a saved view and a shared one too, and its clip plays in the player', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.goto('/datasets/lake~acme%24letters?panel=graph');
	await expect(page.getByText('WebGPU is required (no GPU adapter available)')).toBeVisible();
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');

	// The entity search is a combobox: the arrows move through its matches, Enter picks one.
	const search = page.getByRole('combobox', { name: 'Search entities' });
	await search.fill('harbour');
	await expect(
		page.getByRole('listbox', { name: 'Matching entities' }).getByRole('option'),
	).toHaveCount(2);
	await search.press('ArrowDown');
	await expect(search).toHaveAttribute('aria-activedescendant', /graph-match-0/);
	await expect(page.getByRole('option', { name: /The harbour master/ })).toHaveAttribute(
		'aria-selected',
		'true',
	);
	await search.press('Enter');

	const panel = page.getByRole('complementary', { name: 'The harbour master' });
	await expect(panel.getByText('3 mentions')).toBeVisible();
	await expect(panel.getByRole('button', { name: 'to The harbour', exact: true })).toBeVisible();
	// The selection is the dataset's: the results are the rows that mention the entity, and no search.
	const mentions = async (): Promise<void> => {
		await expect(shown(page, 'Results')).toHaveText('1 row of the graph selection');
		await expect(toolbar(page, 'Results')).toContainText('Graph: The harbour master');
		await expect(results(page).getByRole('listitem')).toHaveCount(1);
	};
	await mentions();
	await expect(page.getByRole('searchbox', { name: /this dataset/ })).toHaveValue('');
	await expect(page).toHaveURL(/\?entity=Entity%3Aa000000000000001&/);
	await newView(page, 'The master');
	// A link that names it lists them again; one that names a search beside it lists the search.
	await page.reload();
	await expect(panel).toBeVisible();
	await mentions();
	// A link written before a graph had node types names its node by its key alone.
	await page.goto('/datasets/lake~acme%24letters?q=fleet&entity=a000000000000001');
	await expect(page.getByRole('searchbox', { name: /this dataset/ })).toHaveValue('fleet');
	await expect(shown(page, 'Results')).toContainText('result');
	await pickerOf(page).click();
	await page.getByRole('menuitemradio', { name: /^The master/ }).click();
	await mentions();
	// The search under the selection is not the view's, and is not in the address while the selection is listed.
	await expect(page).not.toHaveURL(/[?&]q=/);
	// The view's own link brings it back too.
	await page.goto(await sharedLink(page, 'The master'));
	await expect(panel).toBeVisible();
	await mentions();

	await panel.getByRole('button', { name: /The ships came into the harbour at dawn/ }).click();
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('heading', { name: 'A letter from the harbour' })).toBeVisible();
	await expect(page).toHaveURL(/row=letter-001&row=0&/);
});

test('the tree drills into a branch, and a topic chosen lists its rows in the results', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets/lake~acme%24letters?panel=tree&project=acme&table=default');

	await page.getByRole('button', { name: /^Collections — 4 rows/ }).click();
	await page.getByRole('button', { name: /^Letters — 3 rows/ }).focus();
	await page.keyboard.press('Enter');

	await expect(results(page).getByRole('listitem')).toHaveCount(3);
	await expect(
		toolbar(page, 'Tree').getByRole('group', { name: 'Filters' }).getByRole('button', {
			name: 'Clear the topic Letters',
		}),
	).toBeVisible();
	// It is a filter of the dataset's, which the results name as they do any other.
	await expect(toolbar(page, 'Results')).toContainText('Topic is “Letters”');
	await expect(page).toHaveURL(/where=topic\.eq\.Letters/);
	// The drill is kept while the topic is shown.
	await expect(page.getByRole('button', { name: /^Letters — 3 rows/ })).toBeVisible();

	await page.getByRole('button', { name: 'Clear the topic Letters' }).click();
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await expect(page).not.toHaveURL(/where=/);
});

test('a closed popout docks its panel back where it left, in front, and the stored layout is as before', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets/lake~acme%24letters');
	const graphTab = page.getByRole('tab', { name: /^Graph/ });
	await graphTab.click();
	await expect(graphTab).toHaveAttribute('aria-selected', 'true');
	const stored = () => storedLayout(page, 'lake~acme$letters');
	await expect
		.poll(stored, { message: 'the arranged layout stored' })
		.toContain('"activeTabIndex":1');
	const before = await stored();
	// The tabs of the group Graph is a tab of, in order: its tab list owns them by id (`aria-owns`).
	const graphGroup = () =>
		graphTab.evaluate((tab) => {
			const list = [...tab.ownerDocument.querySelectorAll('[role="tablist"]')].find((l) =>
				(l.getAttribute('aria-owns') ?? '').split(' ').includes(tab.id),
			);
			return (list?.getAttribute('aria-owns') ?? '')
				.split(' ')
				.map((id) => tab.ownerDocument.getElementById(id)?.textContent?.trim() ?? '');
		});
	await expect.poll(graphGroup).toEqual(['Atlas', 'Graph', 'Tree']);

	const popout = await popOut(page, 'Graph');
	await expect(graphTab).toHaveCount(0);
	await popout.close();

	await expect
		.poll(graphGroup, { message: 'the tabs of Graph’s group, the popout closed' })
		.toEqual(['Atlas', 'Graph', 'Tree']);
	await expect(graphTab).toHaveAttribute('aria-selected', 'true');
	// The focus is on the panel come back, as a sidebar row leaves it, not on the control that sent it out.
	await expect(page.locator('[data-dock-panel="graph"]')).toBeFocused();
	await expect.poll(stored, { message: 'the stored layout, the popout closed' }).toBe(before);

	await page.reload();
	await expect
		.poll(graphGroup, { message: 'the tabs of Graph’s group, reloaded' })
		.toEqual(['Atlas', 'Graph', 'Tree']);
	await expect(graphTab).toHaveAttribute('aria-selected', 'true');
});

/** The columns the dock holds with the inspector's Player alone on its right. */
const THREE_COLUMNS = [['Results'], ['Atlas', 'Graph', 'Tree'], ['Player']];

/** Open a document, whose Player and what else the inspector holds stand beside the views, and close all but the Player. */
async function openPlayerAlone(page: Page): Promise<void> {
	await page.getByRole('list', { name: 'Documents' }).getByRole('button').first().click();
	await page.getByRole('button', { name: 'Close Values' }).click();
	await page.getByRole('button', { name: 'Close Similar' }).click();
}

test('a panel alone in its group, popped out and closed, is its own column again where it stood', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets/lake~acme%24letters');
	const playerTab = page.getByRole('tab', { name: /^Player/ });
	await openPlayerAlone(page);
	// A layout is stored once the person arranges it: here the Graph brought in front of the views.
	await page.getByRole('tab', { name: /^Graph/ }).click();
	const stored = () => storedLayout(page, 'lake~acme$letters');
	await expect
		.poll(stored, { message: 'the arranged layout stored' })
		.toContain('"activeTabIndex":1');
	const before = await stored();
	const groups = () => dockGroups(page);
	await expect.poll(groups).toEqual(THREE_COLUMNS);

	const popout = await popOut(page, 'Player');
	await expect(playerTab).toHaveCount(0);
	await popout.close();

	await expect
		.poll(groups, { message: 'the dock’s groups, the popout closed' })
		.toEqual(THREE_COLUMNS);
	await expect(page.getByRole('tab', { name: /^Results/ })).toHaveAttribute(
		'aria-selected',
		'true',
	);
	await expect.poll(stored, { message: 'the stored layout, the popout closed' }).toBe(before);
	await page.reload();
	await expect.poll(groups, { message: 'the dock’s groups, reloaded' }).toEqual(THREE_COLUMNS);

	// Reloaded while it is out: its window closes with the page, and the page opens with it where it stood.
	const again = await popOut(page, 'Player');
	await expect(page.getByRole('tab', { name: /^Player/ })).toHaveCount(0);
	await page.reload();
	await expect.poll(() => again.isClosed(), { message: 'the popout window, reloaded' }).toBe(true);
	await expect
		.poll(groups, { message: 'the dock’s groups, reloaded with the Player out' })
		.toEqual(THREE_COLUMNS);
});

test('a panel whose popout window the browser keeps blocking stays where it stood', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	// A browser that refuses every new window, as a popup blocker does.
	await page.addInitScript(() => {
		window.open = () => null;
	});
	await page.goto('/datasets/lake~acme%24letters');
	await openPlayerAlone(page);
	await expect.poll(() => dockGroups(page)).toEqual(THREE_COLUMNS);

	await page.getByRole('button', { name: 'Pop out Player' }).click();
	// Out while the library tries its window again, once a frame for half a second, then given up on.
	await expect(page.getByRole('tab', { name: /^Player/ })).toHaveCount(0);
	await expect
		.poll(() => dockGroups(page), { message: 'the dock’s groups, the popout given up on' })
		.toEqual(THREE_COLUMNS);
	await expect(page.locator('[data-dock-panel="player"]')).toBeFocused();
});

test('a popped-out panel whose window’s stylesheets never answer is shown unstyled once the wait for them is over', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	// The context's clock, installed in every window it opens: the popout's wait is moved on, not waited out.
	await context.clock.install();
	await page.goto('/datasets/lake~acme%24letters?panel=tree');
	await expect(page.getByRole('button', { name: /^Collections — 4 rows/ })).toBeVisible();
	// The popout window's copies of the page's stylesheets: requests that are never answered.
	await context.route(/\.css(\?.*)?$/, () => {});

	const popout = await popOut(page, 'Tree');
	const branch = popout.getByRole('button', { name: /^Collections — 4 rows/ });
	const unanswered = () =>
		popout.evaluate(
			() =>
				[...document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')].filter(
					(link) => link.sheet === null,
				).length,
		);
	await expect
		.poll(unanswered, { message: 'the popout’s stylesheets still loading' })
		.toBeGreaterThan(0);
	await expect(branch).toBeHidden();

	// A minute on: well past the popout's wait for its stylesheets (`STYLES_WAIT_MS` in `popout-styles.ts` of `@ui-kit/core/dock`), which
	// this suite may not import.
	await context.clock.runFor(60_000);
	await expect(branch).toBeVisible();
	expect(await unanswered(), 'the stylesheets, still unanswered').toBeGreaterThan(0);
});

test('a popped-out tree takes its window’s size when the window is resized', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await emulateOpenerWithoutFrames(page);
	await page.goto('/datasets/lake~acme%24letters?panel=tree');
	await expect(page.getByRole('button', { name: /^Collections — 4 rows/ })).toBeVisible();

	const popout = await popOut(page, 'Tree');
	const branch = popout.getByRole('button', { name: /^Collections — 4 rows/ });
	await expect(branch).toBeVisible();
	const map = branch.locator('xpath=ancestor::*[local-name()="svg"][1]');
	const before = (await map.boundingBox())!;

	// The window made larger while the page that opened it renders nothing: the treemap grows with it.
	await whileOpenerRendersNothing(page, async () => {
		await popout.setViewportSize({ width: 1600, height: 1000 });
		await expect
			.poll(
				async () => {
					const box = (await map.boundingBox())!;
					return [box.width - before.width, box.height - before.height];
				},
				{ message: 'how much wider and taller the treemap is, the window 320 by 280 px larger' },
			)
			.toEqual([320, 280]);
	});
});

test('each view says when nothing is built yet, and when its door fails', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/viewer\/api\/datasets\/lake~acme%24nope/,
		'the test opens a dataset that does not exist',
	);
	consoleGuard.allowRefusal(
		500,
		/\/api\/viewer\/api\/(atlas\/status|graph\/status|topics)/,
		'the test fails each view’s door with a 500',
	);
	const who = person('Margaret');
	await signIn(context, who);
	for (const path of ['/api/atlas/status', '/api/graph/status', '/api/topics']) {
		await fault(page, who, path, 'unbuilt');
	}

	await page.goto('/datasets/lake~acme%24letters?panel=atlas');
	await expect(page.getByText('No embedding map yet')).toBeVisible();
	await page.goto('/datasets/lake~acme%24letters?panel=graph');
	await expect(page.getByText('No knowledge graph yet')).toBeVisible();
	await page.goto('/datasets/lake~acme%24letters?panel=tree');
	await expect(page.getByText('No topics yet')).toBeVisible();

	for (const path of ['/api/atlas/status', '/api/graph/status', '/api/topics']) {
		await fault(page, who, path, 'fail');
	}
	for (const [panel, what] of [
		['atlas', 'The embedding map could not be loaded.'],
		['graph', 'The knowledge graph could not be loaded.'],
		['tree', 'The topics could not be loaded.'],
	] as const) {
		await page.goto(`/datasets/lake~acme%24letters?panel=${panel}`);
		await expect(page.getByRole('alert')).toHaveText(what);
		await expect(page.getByText('Details: the viewer could not read the table')).toBeVisible();
		await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
	}

	await page.goto('/datasets/lake~acme%24nope/graph');
	await expect(page.getByRole('alert')).toContainText('No dataset lake~acme$nope that you can see');
});

test('a failed atlas or graph read is tried again, and the panel works once it answers', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		500,
		/\/api\/viewer\/api\/(atlas|graph)\/status/,
		'the test fails the atlas and graph reads once',
	);
	const who = person('Edsger');
	await signIn(context, who);
	for (const [panel, door, after] of [
		['atlas', '/api/atlas/status', 'WebGPU is required (no GPU adapter available)'],
		['graph', '/api/graph/status', 'WebGPU is required (no GPU adapter available)'],
	] as const) {
		await fault(page, who, door, 'fail');
		await page.goto(`/datasets/lake~acme%24letters?panel=${panel}`);
		await expect(page.getByRole('alert')).toBeVisible();
		await fault(page, who, door, 'clear');
		await page.getByRole('button', { name: 'Try again' }).click();
		await expect(page.getByRole('alert')).toHaveCount(0);
		await expect(page.getByText(after)).toBeVisible();
	}
	// The graph is usable again: its search finds an entity.
	await page.getByRole('combobox', { name: 'Search entities' }).fill('fleet');
	await expect(page.getByRole('option', { name: /The fleet/ })).toBeVisible();

	// A graph built from part of its tables says what was left out, and is no less usable.
	await fault(page, who, '/api/graph/status', 'sampled');
	await page.reload();
	// The Graph panel's footer names the cut, and its tooltip gives the whole account.
	const cut = footer(page, 'Graph').getByRole('button', { name: 'Not all of the graph was read' });
	await cut.focus();
	await expect(
		page.getByText(
			'Not all of the graph was read: relationships 2,000 of 9,000 rows read; the read stopped at 72 MiB of values.',
		),
	).toBeVisible();
	await page.getByRole('combobox', { name: 'Search entities' }).fill('fleet');
	await expect(page.getByRole('option', { name: /The fleet/ })).toBeVisible();
	await page.getByRole('combobox', { name: 'Search entities' }).fill('nowhere at all');
	await expect(
		page.getByRole('option', { name: 'No entity matches among the entities read.' }),
	).toBeVisible();
});

test('another dataset’s graph is that dataset’s, and a late answer for the first is not drawn on it', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters?panel=graph');
	await page.getByRole('combobox', { name: 'Search entities' }).fill('harbour');
	// The entity answers 2.5 s late; the reader moves to another dataset before it does.
	await fault(page, who, '/api/graph/entity', 'slow');
	const late = page.waitForResponse((res) => res.url().includes('/api/graph/entity?id=Entity'), {
		timeout: 10_000,
	});
	await page.getByRole('option', { name: /The harbour master/ }).click();
	const mapsOverview = page.waitForResponse(
		(res) =>
			res.url().includes('/api/graph/subgraph') && res.url().includes('dataset=lake%7Eacme%24maps'),
	);
	await gotoInPage(page, '/datasets/lake~acme%24maps?panel=graph');
	// The second dataset's graph has loaded, on its own page, before its entities are searched.
	await mapsOverview;
	await expect(page).toHaveTitle(/^Maps /);

	await page.getByRole('combobox', { name: 'Search entities' }).fill('the');
	await expect(page.getByRole('option', { name: /The coast/ })).toBeVisible();
	await expect(page.getByRole('option', { name: /The harbour/ })).toHaveCount(0);
	// The first dataset's answer arrives while the second's page is up, and draws nothing on it.
	await late;
	// The answer has been handed to the page: two frames later, anything it would draw is drawn.
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
	);
	await expect(page.getByRole('complementary', { name: 'The harbour master' })).toHaveCount(0);
	const subgraphs = (await callsOf(page, who)).filter((c) => c.path === '/api/graph/subgraph');
	expect(subgraphs.at(-1)?.query).toContain('dataset=lake%7Eacme%24maps');
});

/** Whether `target`'s focus ring (its outline and every box shadow drawn outside it) lies inside the nearest ancestor
 *  that clips what overflows it, so no part of the ring is cut. */
async function ringUnclipped(target: Locator): Promise<boolean> {
	return target.evaluate((el) => {
		const style = getComputedStyle(el);
		let out = 0;
		for (const layer of style.boxShadow === 'none' ? [] : style.boxShadow.split(/,(?![^(]*\))/)) {
			if (layer.includes('inset')) continue;
			const lengths = [...layer.matchAll(/(-?[\d.]+)px/g)].map((m) => Number(m[1]));
			const [x = 0, y = 0, blur = 0, spread = 0] = lengths;
			out = Math.max(out, Math.abs(x) + blur + spread, Math.abs(y) + blur + spread);
		}
		if (style.outlineStyle !== 'none')
			out = Math.max(out, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset));
		const ring = el.getBoundingClientRect();
		let clip = el.parentElement;
		while (clip && getComputedStyle(clip).overflow === 'visible') clip = clip.parentElement;
		if (!clip) return true;
		const box = clip.getBoundingClientRect();
		return (
			ring.left - out >= box.left &&
			ring.right + out <= box.right &&
			ring.top - out >= box.top &&
			ring.bottom + out <= box.bottom
		);
	});
}

test('the header’s view picker names the view applied or says none is, makes, changes, defaults and deletes one by keyboard, and no bar sits above the dock', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	const picker = pickerOf(page);
	const choice = (name: string): Locator =>
		page.getByRole('menu').getByRole('menuitemradio', { name: new RegExp(`^${name}`) });
	const tabs = async (): Promise<string[]> => page.getByRole('tab').allInnerTexts();
	// The open menu's rows; the first takes the focus as it opens.
	const items = page.getByRole('menu').locator('[role^="menuitem"]');

	// Beside the dataset's name, next in the Tab order after the path, its focus ring whole; nothing about views above
	// the dock.
	await expect(picker).toHaveAccessibleName('View: no view');
	await expect(picker).toHaveText('Views');
	await expect(page.getByRole('group', { name: 'Saved views' })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Saved views' })).toHaveCount(0);
	const datasets = page
		.getByRole('navigation', { name: 'Breadcrumb' })
		.getByRole('link', { name: 'Datasets' });
	await datasets.focus();
	expect(await ringUnclipped(datasets)).toBe(true);
	await page.keyboard.press('Tab');
	await expect(picker).toBeFocused();
	expect(await ringUnclipped(picker)).toBe(true);

	// A view made from the picker's form is named, checked in its list, and the focus comes back to the picker.
	await page.getByRole('button', { name: 'Open a panel' }).first().click();
	await page.getByRole('menuitem', { name: /^Tree/ }).click();
	await newView(page, 'Tree first');
	await expect(picker).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(items.first()).toBeFocused();
	await expect(choice('Tree first')).toHaveAttribute('aria-checked', 'true');
	// Save changes is refused with its reason, which the arrows reach.
	await page.getByRole('menuitem', { name: 'New view…' }).focus();
	await page.keyboard.press('ArrowDown');
	const save = page.getByRole('menuitem', { name: 'Save changes', exact: true });
	await expect(save).toBeFocused();
	await expect(save).toHaveAttribute('aria-disabled', 'true');
	await expect(save).toHaveAccessibleDescription('No changes to save.');
	await page.keyboard.press('Enter');
	await expect(save).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(picker).toBeFocused();

	// Moving on from it is said, in words and on hover; choosing it again brings back what it holds; Save changes
	// writes the change into it.
	await page.getByRole('button', { name: 'Close Tree' }).click();
	await expect(picker).toHaveAccessibleName('View: Tree first (unsaved changes)');
	await expect(picker).toContainText('· unsaved');
	await expect(picker).toHaveAttribute('title', 'Tree first has unsaved changes');
	await picker.click();
	await choice('Tree first').click();
	await expect(page.getByRole('tab', { name: /^Tree/ })).toHaveAttribute('aria-selected', 'true');
	await expect(picker).toHaveAccessibleName('View: Tree first');
	await page.getByRole('button', { name: 'Close Tree' }).click();
	await picker.click();
	await page.getByRole('menuitem', { name: 'Save changes to Tree first' }).click();
	await expect(picker).toHaveAccessibleName('View: Tree first');
	await expect(
		page.getByRole('status').filter({ hasText: 'Saved changes to Tree first.' }),
	).toBeVisible();

	// Two more views; the applied one is made the default by keyboard, under its own name in the menu.
	await newView(page, 'Graph too');
	await newView(page, 'Spare');
	await picker.click();
	await choice('Graph too').click();
	await expect(picker).toHaveAccessibleName('View: Graph too');
	const arranged = await tabs();
	await picker.focus();
	await page.keyboard.press('Enter');
	// The menu takes the focus, its arrows move it, and Enter does the focused act.
	await expect(items.first()).toBeFocused();
	await page.keyboard.press('ArrowDown');
	await expect(items.nth(1)).toBeFocused();
	const byDefault = page
		.getByRole('menu')
		.getByRole('menuitemcheckbox', { name: 'Make default: Graph too' });
	await expect(byDefault).toHaveAttribute('aria-checked', 'false');
	await expect(byDefault).toHaveText('Make default');
	await byDefault.focus();
	await page.keyboard.press('Enter');
	await picker.focus();
	await page.keyboard.press('Enter');
	// Opened by the keyboard, the menu moves the focus to its first row a tick later (bits-ui's own): the focus is
	// moved on from there, or that tick takes it back.
	await expect(items.first()).toBeFocused();
	await expect(
		page.getByRole('menu').getByRole('menuitemcheckbox', { name: 'Default: Graph too' }),
	).toHaveAttribute('aria-checked', 'true');
	await expect(choice('Graph too')).toHaveText(/default$/);

	// A view not applied is made the default from its row's submenu, by the right arrow, and another is deleted after a
	// yes: the view applied and what is on screen stay as they were.
	await page.getByRole('menuitem', { name: 'More for Tree first' }).focus();
	await page.keyboard.press('ArrowRight');
	const more = (name: string): Locator => page.getByRole('menu', { name: `More for ${name}` });
	await expect(more('Tree first').locator('[role^="menuitem"]').first()).toBeFocused();
	await more('Tree first')
		.getByRole('menuitemcheckbox', { name: 'Make default: Tree first' })
		.click();
	await picker.click();
	await expect(choice('Tree first')).toHaveText(/default$/);
	await expect(choice('Graph too')).not.toHaveText(/default$/);
	await page.getByRole('menuitem', { name: 'More for Spare' }).click();
	await more('Spare').getByLabel('Delete Spare', { exact: true }).click();
	const asked = page.getByRole('alertdialog', { name: 'Delete Spare?' });
	await expect(asked).toHaveAccessibleDescription('This cannot be undone.');
	// Cancel is where the focus starts: Enter keeps the view.
	await expect(asked.getByRole('button', { name: 'Cancel' })).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(asked).toHaveCount(0);
	await expect(picker).toBeFocused();
	await picker.click();
	await page.getByRole('menuitem', { name: 'More for Spare' }).click();
	await more('Spare').getByLabel('Delete Spare', { exact: true }).click();
	await asked.getByRole('button', { name: 'Delete' }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Deleted: Spare.' })).toBeVisible();
	await expect(picker).toHaveAccessibleName('View: Graph too');
	expect(await tabs()).toEqual(arranged);

	// The applied view deleted by keyboard, after a yes: no view is applied, and the screen stays as arranged.
	await picker.focus();
	await page.keyboard.press('Enter');
	await expect(items.first()).toBeFocused();
	await expect(choice('Spare')).toHaveCount(0);
	await page.getByRole('menu').getByLabel('Delete Graph too', { exact: true }).focus();
	await page.keyboard.press('Enter');
	await page
		.getByRole('alertdialog', { name: 'Delete Graph too?' })
		.getByRole('button', { name: 'Delete' })
		.click();
	await expect(picker).toHaveAccessibleName('View: no view');
	await expect(page.getByRole('status').filter({ hasText: 'Deleted: Graph too.' })).toBeVisible();
	await picker.click();
	await expect(choice('Graph too')).toHaveCount(0);
	await expect(choice('Tree first')).toHaveAttribute('aria-checked', 'false');
	await page.keyboard.press('Escape');
	expect(await tabs()).toEqual(arranged);

	// Only a dataset's page has it.
	await page.goto('/datasets');
	await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
	await expect(picker).toHaveCount(0);
});

test('a view shared from the picker shows its link in the picker, copies it and moves nothing on the page; a refused clipboard leaves the link selected to copy by hand', async ({
	page,
	context,
}) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	const picker = pickerOf(page);
	await newView(page, 'Harbour');
	const firstTab = page.getByRole('tab').first();
	const before = await firstTab.boundingBox();

	await picker.click();
	await page.getByRole('menu').getByLabel('Share a link to Harbour', { exact: true }).click();
	const shared = page.getByRole('group', { name: 'Shared: Harbour' });
	const field = shared.getByRole('textbox', { name: 'The link to Harbour' });
	const link = await field.inputValue();
	expect(link).toMatch(/\/datasets\/lake~acme%24letters\?view=[0-9a-f]{32}$/);
	// Nothing was put above the dock.
	expect(await firstTab.boundingBox()).toEqual(before);
	await shared.getByRole('button', { name: 'Copy link' }).click();
	await expect(shared.getByRole('status')).toHaveText('Link copied.');
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);
	await page.keyboard.press('Escape');
	await expect(shared).toHaveCount(0);
	await expect(picker).toBeFocused();
	expect(await firstTab.boundingBox()).toEqual(before);
	// Shared again as it is, it has the link it has.
	await picker.click();
	await page.getByRole('menu').getByLabel('Share a link to Harbour', { exact: true }).click();
	await expect(field).toHaveValue(link);
	await page.keyboard.press('Escape');
	await picker.click();
	await expect(page.getByRole('menuitemradio', { name: /^Harbour\s*shared$/ })).toHaveCount(1);
	await page.keyboard.press('Escape');

	// A clipboard that refuses (a stand-in for a denied permission: the browser's write answers NotAllowedError) leaves
	// the link shown and selected, and says to copy it by hand.
	await page.addInitScript(() => {
		navigator.clipboard.writeText = () =>
			Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'));
	});
	await page.reload();
	await picker.click();
	await page
		.getByRole('menu')
		.getByRole('menuitemradio', { name: /^Harbour\s*shared$/ })
		.click();
	await expect(picker).toHaveAccessibleName('View: Harbour (shared)');
	await picker.click();
	await page.getByRole('menu').getByLabel('Copy link to Harbour', { exact: true }).click();
	const copied = page.getByRole('group', { name: 'Link to Harbour' });
	await expect(copied.getByRole('status')).toHaveText(
		'The link could not be copied here: it is selected, copy it by hand.',
	);
	const again = copied.getByRole('textbox', { name: 'The link to Harbour' });
	await expect(again).toBeFocused();
	await expect(again).toHaveValue(link);
	const selected = (): Promise<boolean> =>
		again.evaluate(
			(el: HTMLInputElement) => el.selectionStart === 0 && el.selectionEnd === el.value.length,
		);
	expect(await selected()).toBe(true);
	// Tried again from the popover's own button, the field takes the focus back, selected.
	await copied.getByRole('button', { name: 'Copy link' }).click();
	await expect(again).toBeFocused();
	expect(await selected()).toBe(true);
});

test('a reload, or the link sent to someone else, shows the search, the row opened and the panel maximized', async ({
	page,
	context,
	browser,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	await page.getByRole('searchbox', { name: /this dataset/ }).fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	await expect(results(page).getByRole('listitem')).toHaveCount(3);
	await results(page)
		.getByRole('button', { name: /The harbour master counted twelve/ })
		.click();
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByText('Page 2 of 2')).toBeVisible();
	await page.getByRole('button', { name: 'Maximize Player' }).click();
	await expect(page).toHaveURL(/q=harbour.*row=letter-001&row=1.*max=player/);

	await page.reload();
	await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible();
	await expect(player.getByText('Page 2 of 2')).toBeVisible();
	await page.getByRole('button', { name: 'Restore' }).click();
	await expect(page.getByRole('searchbox', { name: /this dataset/ })).toHaveValue('harbour');
	await expect(results(page).getByRole('listitem')).toHaveCount(3);

	// Another person, on another browser with no layout of theirs, lands on the same view.
	const link = page.url();
	const other = await browser.newContext();
	await signIn(other, person('Grace'));
	const theirs = await other.newPage();
	await theirs.goto(link);
	await expect(theirs.getByRole('searchbox', { name: /this dataset/ })).toHaveValue('harbour');
	await expect(
		theirs.getByRole('region', { name: 'Player' }).getByText('Page 2 of 2'),
	).toBeVisible();
	await other.close();
});

test('a failed graph read is asked once, and Try again asks exactly once more', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		500,
		/\/api\/viewer\/api\/graph\/subgraph/,
		'the test fails the graph read',
	);
	const who = person('Barbara');
	await signIn(context, who);
	await fault(page, who, '/api/graph/subgraph', 'fail');
	await page.goto('/datasets/lake~acme%24letters?panel=graph');
	await expect(page.getByRole('alert')).toHaveText('The graph could not be loaded.');
	const subgraphs = async () =>
		(await callsOf(page, who)).filter((call) => call.path === '/api/graph/subgraph').length;
	// Long enough for a loop to have asked many times over.
	// oxlint-disable-next-line no-restricted-properties -- proves no read follows: an absence no event marks
	await page.waitForTimeout(1500);
	expect(await subgraphs()).toBe(1);

	await page.getByRole('button', { name: 'Try again' }).click();
	await expect.poll(subgraphs).toBe(2);
	// oxlint-disable-next-line no-restricted-properties -- proves no read follows: an absence no event marks
	await page.waitForTimeout(1500);
	expect(await subgraphs()).toBe(2);
});

test('moving to another dataset and Back returns to the first dataset’s own view', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	await page.getByRole('searchbox', { name: /this dataset/ }).fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	await results(page)
		.getByRole('button', { name: /The harbour master counted twelve/ })
		.click();
	await expect(page).toHaveURL(/q=harbour.*row=letter-001&row=1/);
	const first = page.url();

	await gotoInPage(page, '/datasets/lake~acme%24maps?panel=graph&entity=Place%3A1');
	await expect(page.getByRole('complementary', { name: 'The coast' })).toBeVisible();
	await page.goBack();

	await expect(page).toHaveTitle(/^Letters /);
	await expect(page).toHaveURL(first);
	await expect(page.getByRole('searchbox', { name: /this dataset/ })).toHaveValue('harbour');
	await expect(page.getByRole('region', { name: 'Player' }).getByText('Page 2 of 2')).toBeVisible();
});

test('a link to the dataset already open brings in front what it names: an entity, a panel, a maximized one', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?panel=graph');
	await expect(page.getByText('WebGPU is required (no GPU adapter available)')).toBeVisible();
	await gotoInPage(page, '/datasets/lake~acme%24letters?entity=a000000000000004&max=tree');
	await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Tree', exact: true, level: 2 })).toBeAttached();
	await page.getByRole('button', { name: 'Restore' }).click();
	await page.getByRole('tab', { name: /^Graph/ }).click();
	const fleet = page.getByRole('complementary', { name: 'The fleet' });
	await expect(fleet).toBeVisible();

	// What it cannot use of such a link is said, as it is of the link a page opens by, and changes nothing.
	await gotoInPage(page, `/datasets/lake~acme%24letters?entity=${'n'.repeat(1025)}`);
	await expect(
		page.getByText(
			'This link’s node of the graph was not selected: its id is longer than 1024 characters.',
		),
	).toBeVisible();
	await expect(fleet).toBeVisible();
});

test('a link’s row waits for the link’s search in the address, and a newer search drops it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	let release: () => void = () => {};
	const held = new Promise<void>((done) => (release = done));
	let first = true;
	await page.route('**/api/search/api/search?*', async (route) => {
		if (first) {
			first = false;
			await held;
		}
		await route.continue();
	});
	await page.goto('/datasets/lake~acme%24letters?q=harbour&row=letter-001&row=1');
	await expect(page.getByRole('searchbox', { name: /this dataset/ })).toHaveValue('harbour');
	// The search has not answered: the address still names the row the link opened.
	await expect(page).toHaveURL(/row=letter-001&row=1/);

	await page.getByRole('searchbox', { name: /this dataset/ }).fill('fleet');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	release();
	await expect(page.getByRole('searchbox', { name: /this dataset/ })).toHaveValue('fleet');
	await expect(page).not.toHaveURL(/row=/);
	// The inspector it had opened for the row has nothing to show, and leaves the dock.
	await expect(page.getByRole('region', { name: 'Player' })).toHaveCount(0);
});

test('a topic chosen in the maximized tree lists its rows over the one open there, which stands in the inspector once the tree is docked again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets/lake~acme%24letters?max=tree');
	const topic = (name: string): Locator =>
		page.getByRole('button', { name: new RegExp(`^${name} — `) });
	/** How much of the panel's width the tree has: all of it, until a topic's rows stand beside it. */
	const share = async (): Promise<number> => {
		const widths = await Promise.all(
			[
				page.locator('svg', { has: topic('Letters') }),
				page.locator('[data-dock-panel="tree"]'),
			].map((box) => box.evaluate((node) => node.getBoundingClientRect().width)),
		);
		return widths[0]! / widths[1]!;
	};
	await topic('Collections').click();
	await expect(topic('Letters')).toBeVisible();
	expect(await share()).toBeGreaterThan(0.95);
	await topic('Letters').press('Enter');
	const letters = page.getByRole('region', { name: 'Letters', exact: true });
	await expect(letters).toBeVisible();
	expect(await share()).toBeLessThan(0.75);
	// The tree is the same one, the keyboard still on the topic chosen.
	await expect(topic('Letters')).toBeFocused();
	await letters.getByRole('button', { name: /The harbour master counted twelve/ }).click();
	await expect(letters.getByRole('heading', { name: 'A letter from the harbour' })).toBeVisible();

	await topic('Maps').click();
	const maps = page.getByRole('region', { name: 'Maps', exact: true });
	await expect(maps.getByRole('button', { name: /Soundings along the harbour/ })).toBeVisible();
	await expect(page.getByRole('heading', { name: 'A letter from the harbour' })).toHaveCount(0);
	await maps.getByRole('button', { name: 'Close the rows' }).click();
	await expect(maps).toHaveCount(0);
	expect(await share()).toBeGreaterThan(0.95);

	await page.getByRole('button', { name: 'Restore' }).click();
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('heading', { name: 'A letter from the harbour' })).toBeVisible();
	await expect(player.getByText('Page 2 of 2')).toBeVisible();
});

test('a view saved with nothing selected is not one changed since for the item opened in it; one saved with an item open, beside the rest or maximized, is opened with nothing selected without its empty inspector, and the next item opens as that one stood', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets/lake~acme%24letters');
	const views = THREE_COLUMNS.slice(0, 2);
	const picker = pickerOf(page);
	const first = page.getByRole('list', { name: 'Documents' }).getByRole('button').first();
	await expect(first).toBeVisible();
	await newView(page, 'Nothing open');
	await first.click();
	await tab(page, 'Values').click();
	await expect(page.locator('[data-dock-panel="row"]')).toBeVisible();
	await expect(picker).toHaveAccessibleName('View: Nothing open');

	await page.goto('/datasets/lake~acme%24letters');
	await openPlayerAlone(page);
	await expect.poll(() => dockGroups(page)).toEqual(THREE_COLUMNS);
	await newView(page, 'Beside the views');
	await page.keyboard.press('Escape');
	await expect.poll(() => dockGroups(page)).toEqual(views);
	await expect(picker).toHaveAccessibleName('View: Beside the views');

	await first.click();
	await page.getByRole('button', { name: 'Maximize Player' }).click();
	await newView(page, 'The item alone');
	await expect(picker).toHaveAccessibleName('View: The item alone');

	for (const name of ['Beside the views', 'The item alone']) {
		await page.goto('/datasets/lake~acme%24letters');
		await picker.click();
		await page.getByRole('menuitemradio', { name: new RegExp(`^${name}`) }).click();
		await expect(picker).toHaveAccessibleName(`View: ${name}`);
		expect(await dockGroups(page)).toEqual(views);
		await first.click();
		const alone = page.getByRole('button', { name: 'Restore' });
		if (name === 'The item alone') await expect(alone).toBeVisible();
		else await expect.poll(() => dockGroups(page)).toEqual(THREE_COLUMNS);
		await expect(picker).toHaveAccessibleName(`View: ${name}`);
	}
});

test('a link whose row the dataset cannot hold says it was not opened, and opens no empty inspector for it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets/lake~acme%24letters?q=harbour&row=letter-001&row=1&row=0');
	await expect(
		page.getByRole('status').filter({ hasText: 'This link’s item was not opened' }),
	).toContainText('it names it by 3 values, where an item of this dataset is named by 2');
	await expect(results(page)).toBeVisible();
	await expect.poll(() => dockGroups(page)).toEqual(THREE_COLUMNS.slice(0, 2));
	await expect(page).not.toHaveURL(/row=/);
});

/** Move to `path` client-side, as a link inside the app would, without leaving the dataset's layout. */
async function gotoInPage(page: Page, path: string): Promise<void> {
	await page.evaluate((href) => {
		(window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
		const link = document.createElement('a');
		link.href = href;
		link.textContent = 'move';
		document.body.append(link);
		link.click();
	}, path);
	await page.waitForURL((url) => `${url.pathname}${url.search}`.startsWith(path.split('?')[0]!));
	expect(
		await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument),
	).toBe(true);
}

test('every panel’s toolbar draws its tools in one order, search or scope, filters, view, more, each naming what it does, and Help is in More', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	// Icon buttons the design system draws with a name and a tooltip: a stepper's steps, a chip's remove and a folded
	// path's ellipsis.
	const ICON_ONLY =
		/^(Fewer grid columns|More grid columns|Remove .*|Clear .*|Show the levels above)$/;
	const inOrder = async (panel: string, expected: string[]): Promise<void> => {
		await expect(toolbar(page, panel)).toBeVisible();
		// A view's controls fold into More where the panel has no room for them, the order kept.
		const drawn = await groupsAsDrawn(page, panel);
		expect(drawn).toEqual(expected.filter((group) => group !== 'View' || drawn.includes('View')));
		for (const button of await toolbar(page, panel).getByRole('button').all()) {
			if (!(await button.isVisible())) continue;
			const name = (await button.getAttribute('aria-label')) ?? '';
			if (ICON_ONLY.test(name)) continue;
			// A word, or, where the panel was too narrow for it, its icon named by it.
			expect(
				((await button.innerText()) || '').trim() || name,
				`a word on ${panel}'s ${name}`,
			).not.toBe('');
		}
		const more = toolbar(page, panel).getByRole('button', { name: 'More', exact: true });
		await more.click();
		await expect(
			page.getByRole('dialog', { name: `More of ${panel}` }).getByRole('button', { name: 'Help' }),
		).toBeVisible();
		await more.click();
		await expect(page.getByRole('dialog', { name: `More of ${panel}` })).toHaveCount(0);
	};
	await page.goto('/datasets/lake~acme%24letters?panel=graph');
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	// The Filters button opens the filters, so it is drawn with them.
	await expect(
		toolbar(page, 'Results').getByRole('group', { name: 'Filters' }).getByRole('button', {
			name: 'Filters',
		}),
	).toBeVisible();
	await inOrder('Results', ['Search', 'Filters', 'View', 'More']);
	await inOrder('Graph', ['Scope', 'View', 'More']);
	// The graph's Help says what its drawing means: what a node's size counts, and what a click on one does.
	await toolbar(page, 'Graph').getByRole('button', { name: 'More', exact: true }).click();
	await page.getByRole('button', { name: 'Help', exact: true }).click();
	await expect(
		page.getByText('An entity’s size is how many others it relates to here'),
	).toBeVisible();
	await expect(page.getByText('an entity to list the rows it is found in.')).toBeVisible();
	await page.keyboard.press('Escape');
	await page.goto('/datasets/lake~acme%24letters?panel=tree&table=default');
	await page.getByRole('button', { name: /^Collections — 4 rows/ }).click();
	await page.getByRole('button', { name: /^Letters — 3 rows/ }).focus();
	await page.keyboard.press('Enter');
	await inOrder('Tree', ['Scope', 'Filters', 'View', 'More']);
	await expect(shown(page, 'Tree')).toHaveText('4 rows');
});

test('a panel with no tab bar over it, maximized or in a window of its own, keeps its tools off its edge', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	/** How far under the panel's edge its first tool stands. */
	const room = (on: Page): Promise<number> =>
		toolbar(on, 'Tree').evaluate(
			(tools) =>
				tools.querySelector('button')!.getBoundingClientRect().top -
				tools.closest('section')!.getBoundingClientRect().top,
		);
	await page.goto('/datasets/lake~acme%24letters?panel=tree&max=tree');
	await expect(page.getByRole('button', { name: /^Collections — 4 rows/ })).toBeVisible();
	expect(await room(page)).toBeGreaterThanOrEqual(6);

	await page.getByRole('button', { name: 'Restore' }).click();
	const popout = await popOut(page, 'Tree');
	await expect(popout.getByRole('button', { name: /^Collections — 4 rows/ })).toBeVisible();
	expect(await room(popout)).toBeGreaterThanOrEqual(6);
});

/** The layout this browser keeps for `dataset` (`#lib/dock/store.ts`) once its autosave has written it, as stored. */
function storedLayout(page: Page, dataset: string): Promise<string | null> {
	return page.evaluate((name) => {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i)!;
			if (!key.startsWith('workbench-dock')) continue;
			const doc = JSON.parse(localStorage.getItem(key)!) as {
				layouts?: { dataset: string; layout: unknown }[];
			};
			const kept = doc.layouts?.find((l) => l.dataset === name);
			if (kept) return JSON.stringify(kept.layout);
		}
		return null;
	}, dataset);
}
