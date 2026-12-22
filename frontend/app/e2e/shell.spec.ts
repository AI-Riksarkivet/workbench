import type { Locator, Page } from '@playwright/test';
import { callsOf, expect, test, person, signIn } from './session';
import {
	ANNOTATE,
	EXPLORE,
	offered,
	rail,
	railRow,
	railState,
	railSwitch,
	toggleRail,
} from './rail';
import { footer, toolbar } from './panel';

// The app's shell on the built app: its one navigation, the rail, and how it follows where the reader is. Run in the
// `webgpu` project (`playwright.config.ts`), Chromium's new headless mode, where page transitions run as in a person's
// browser: it is across one that a rail row's tooltip came back, and the headless shell runs none.

const LETTERS = '/datasets/lake~acme%24letters';
/** An item's labeling canvas, whose rail starts as icons. */
const ITEM = '/projects/pages/tasks/pages-t1?project=pages';

test('a rail row’s tooltip does not open over the page its click went to, under the pointer resting on it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/pages');
	// The rail as icons, where its rows' names are tooltips: a project's page opens it, so the reader collapses it.
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');
	// A project's screen, opened from an item's own page.
	await page.goto(ITEM);
	const browse = rail(page).getByRole('link', { name: 'Browse', exact: true });
	await browse.evaluate((row) =>
		row.addEventListener('pointerleave', () =>
			row.addEventListener('pointerenter', () => row.setAttribute('data-came-back', '')),
		),
	);
	const box = await browse.boundingBox();
	if (!box) throw new Error('the row has no box');
	await browse.click();
	await expect(page).toHaveURL(/\/projects\/pages\?.*tab=browse/);
	// The page transition covers the rail for a moment, so the row sees the pointer leave and come back though it never
	// moved, and a row that is an icon opens its tooltip at once. The browser looks again at what lies under a pointer
	// resting still only when the page is laid out anew, so where it rests is told again until the row has seen it.
	await expect(async () => {
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		await expect(browse).toHaveAttribute('data-came-back', '', { timeout: 100 });
	}).toPass();
	const shown = page.locator('[data-slot="tooltip-content"]').filter({ visible: true });
	await expect(shown).toHaveCount(0);
	// Once the pointer moves on, the rail's names show again on a hover.
	await page.mouse.move(600, 400);
	await browse.hover();
	await expect(shown).toContainText('Browse');
});

/** The rail's tooltip saying `text`, shown now. */
const tooltip = (page: Page, text: string): Locator =>
	page.locator('[data-slot="tooltip-content"]').filter({ visible: true, hasText: text });

/** The switcher's list of recent places, by its name. */
const recents = (page: Page, kind: 'datasets' | 'projects'): Locator =>
	page.getByRole('listbox', { name: `Recent ${kind}` }).getByRole('option');

/** The tab panel `name` heads holds the focus. */
async function focusedIn(page: Page, name: string): Promise<void> {
	await expect
		.poll(() =>
			page.evaluate(() => {
				const panel = document.activeElement?.closest('[role="tabpanel"]');
				const by = panel?.getAttribute('aria-labelledby');
				return by ? (document.getElementById(by)?.textContent ?? null) : null;
			}),
		)
		.toBe(name);
}

test('a dataset’s sidebar is the switch, the dataset switcher and the panels, each with its icon, and nothing else', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');

	// The switch: Explore marked as where the reader is.
	await expect(railRow(page, EXPLORE)).toHaveAttribute('aria-current', 'true');
	await expect(railRow(page, ANNOTATE)).not.toHaveAttribute('aria-current');
	// The switcher names the open dataset and its source, its id the tooltip.
	const switcher = rail(page).getByRole('combobox', { name: 'Dataset' });
	await expect(switcher).toHaveText(/^\s*acme\$letters\s*lake\s*$/);
	await expect(switcher).toHaveAttribute('title', 'lake~acme$letters');
	// The panels, each drawn with its icon.
	const panels = rail(page).getByRole('list', { name: 'Panels' });
	await expect(panels.getByRole('link')).toHaveText([
		'Results',
		'Player',
		'Row',
		'Neighbours',
		'Atlas',
		'Graph',
		'Tree',
		'Query',
		'Schema',
		'Reads',
	]);
	await expect(panels.getByRole('link').locator('svg')).toHaveCount(10);

	// A panel's row brings it in front with the focus, as the dock's own menu does, and the address carries it; a row
	// whose panel is already in front moves the focus to it.
	const tree = panels.getByRole('link', { name: 'Tree', exact: true });
	await tree.click();
	await expect(page.getByRole('tab', { name: /^Tree/ })).toHaveAttribute('aria-selected', 'true');
	await expect(page).toHaveURL(/panel=tree/);
	await expect(tree).toHaveAttribute('aria-current', 'true');
	await focusedIn(page, 'Tree');
	await panels.getByRole('link', { name: 'Results', exact: true }).click();
	await focusedIn(page, 'Results');

	// No action, no saved view and no description is in the sidebar.
	await expect(rail(page).getByText('Send to a project')).toHaveCount(0);
	await expect(rail(page).getByText('Description')).toHaveCount(0);
	await expect(rail(page).getByText('Saved views')).toHaveCount(0);
	// The dock's menu opens panels alone: the description is the Schema panel's; sending is the Results panel's footer action, once something is listed.
	const menu = page.getByRole('button', { name: 'Open a panel' }).first();
	await menu.click();
	await expect(page.getByRole('menuitem', { name: /Send/ })).toHaveCount(0);
	await expect(page.getByRole('menuitem', { name: /Descri/ })).toHaveCount(0);
	await page.keyboard.press('Escape');
	const send = footer(page, 'Results').getByRole('button', { name: /^Send/ });
	await expect(send).toHaveAccessibleDescription(
		'Search, or select a region of the atlas, then send what is listed to a project.',
	);
	const search = page.getByRole('searchbox', { name: /this dataset/ });
	await search.fill('harbour');
	await search.press('Enter');
	await expect(
		page.getByRole('list', { name: 'Search results' }).getByRole('listitem').first(),
	).toBeVisible();
	await send.click();
	await expect(page.getByRole('dialog')).toBeVisible();
});

test('a panel opened among more tabs than its group has room for shows its tab', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	// With an item open the inspector stands beside the group the views share, which leaves it a third of the window.
	await page.getByRole('list', { name: 'Documents' }).getByRole('button').first().click();
	await expect(page.getByRole('tab', { name: 'Player', exact: true })).toBeVisible();
	const panels = rail(page).getByRole('list', { name: 'Panels' });
	for (const name of ['Query', 'Schema', 'Reads']) {
		await panels.getByRole('link', { name, exact: true }).click();
		await expect(page.getByRole('tab', { name, exact: true })).toBeInViewport({ ratio: 0.95 });
	}
	// A dock made narrower, by the sidebar slid open beside it, goes on showing it.
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	// Slid open means its transitions are over: run to their end, or ended by the page changing under them.
	await page.evaluate(() =>
		Promise.allSettled(
			document
				.getAnimations()
				.filter((a) => a instanceof CSSTransition)
				.map((a) => a.finished),
		),
	);
	await expect(page.getByRole('tab', { name: 'Reads', exact: true })).toBeInViewport({
		ratio: 0.95,
	});
});

test('a dataset opened before is chosen from the switcher’s recents, by a click or by its name and Enter, without the Datasets page', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24maps');
	await expect(rail(page).getByRole('combobox', { name: 'Dataset' })).toHaveText(/acme\$maps/);
	await page.goto(LETTERS);
	await toggleRail(page);
	const switcher = rail(page).getByRole('combobox', { name: 'Dataset' });
	await expect(switcher).toHaveText(/acme\$letters/);

	const went: string[] = [];
	page.on('framenavigated', (frame) => went.push(new URL(frame.url()).pathname));
	await switcher.click();
	const options = recents(page, 'datasets');
	// Most recent first; the way to every dataset is a link under the list, not one of its rows.
	await expect(options).toHaveText([/^acme\$letters/, /^acme\$maps/]);
	await expect(page.getByRole('link', { name: 'All datasets' })).toBeVisible();
	await expect(page.getByRole('status').filter({ hasText: 'available' })).toHaveText(
		'2 datasets available.',
	);
	await options.filter({ hasText: 'acme$maps' }).click();
	await expect(page).toHaveURL(/\/datasets\/lake~acme%24maps/);
	await expect(switcher).toHaveText(/acme\$maps/);

	// A name typed and Enter opens that dataset; a text that matches none says so, and Enter does nothing.
	await switcher.click();
	const field = page.getByRole('combobox', { name: 'Search recent datasets' });
	await field.fill('nothing like it');
	await expect(page.getByText('No recent dataset matches.')).toBeVisible();
	await expect(options).toHaveCount(0);
	await field.press('Enter');
	await expect(page).toHaveURL(/\/datasets\/lake~acme%24maps/);
	await field.fill('letters');
	await expect(options).toHaveText([/^acme\$letters/]);
	await expect(options.first()).toHaveAttribute('aria-selected', 'true');
	await field.press('Enter');
	await expect(page).toHaveURL(/\/datasets\/lake~acme%24letters/);
	await expect(switcher).toHaveText(/acme\$letters/);
	expect(went.filter((path) => path === '/datasets')).toEqual([]);

	// On the list page nothing is chosen, and the recents are still offered.
	await railRow(page, EXPLORE).click();
	await expect(page).toHaveURL(/\/datasets(\?|$)/);
	await expect(railRow(page, EXPLORE)).toHaveAttribute('aria-current', 'page');
	await expect(switcher).toHaveText(/Choose a dataset/);
	await switcher.click();
	await expect(options).toHaveText([/^acme\$letters/, /^acme\$maps/]);
});

test('the sidebar as icons has one switch, the half the reader is in on top: pressed it offers both, and the one chosen is on top', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	// The reader keeps the rail as icons on the lists too.
	await page.goto('/datasets');
	await toggleRail(page);
	await page.goto(LETTERS);
	const theSwitch = railSwitch(page);
	await expect(theSwitch).toHaveAccessibleName(`${EXPLORE} · switch to ${ANNOTATE}`);
	await expect(railRow(page, EXPLORE)).toHaveCount(0);
	await expect(railRow(page, ANNOTATE)).toHaveCount(0);
	await theSwitch.hover();
	await expect(tooltip(page, `${EXPLORE} · switch to ${ANNOTATE}`)).toBeVisible();

	// Both are offered, the one the reader is in marked, and nothing lies over them.
	await theSwitch.click();
	await expect(page.getByRole('menu').getByRole('menuitem')).toHaveText([
		new RegExp(`^\\s*${EXPLORE}\\s`),
		new RegExp(`^\\s*${ANNOTATE}\\s`),
	]);
	await expect(offered(page, EXPLORE)).toHaveAttribute('aria-current', 'true');
	await expect(offered(page, ANNOTATE)).not.toHaveAttribute('aria-current');
	await expect(tooltip(page, 'switch to')).toHaveCount(0);

	await offered(page, ANNOTATE).click();
	await expect(page).toHaveURL(/\/projects(\?|$)/);
	await expect(page.getByRole('menu')).toHaveCount(0);
	await expect(theSwitch).toHaveAccessibleName(`${ANNOTATE} · switch to ${EXPLORE}`);
	await expect(tooltip(page, 'switch to')).toHaveCount(0);

	// By the keyboard alone, and with a modifier into a tab of its own.
	await theSwitch.focus();
	await page.keyboard.press('Enter');
	await expect(offered(page, EXPLORE)).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(page).toHaveURL(/\/datasets(\?|$)/);
	await expect(theSwitch).toHaveAccessibleName(`${EXPLORE} · switch to ${ANNOTATE}`);
	for (const ask of [
		(half: Locator) => half.click({ modifiers: ['ControlOrMeta'] }),
		(half: Locator) => half.press('ControlOrMeta+Enter'),
	]) {
		await theSwitch.click();
		const opened = context.waitForEvent('page');
		await ask(offered(page, ANNOTATE));
		const tab = await opened;
		await expect(tab).toHaveURL(/\/projects(\?|$)/);
		await tab.close();
		await expect(page).toHaveURL(/\/datasets(\?|$)/);
	}
});

test('the sidebar opened or collapsed by its key keeps the focus on the half the reader is in, and shuts the menu that offered both', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	await railSwitch(page).press('Enter');
	await expect(offered(page, EXPLORE)).toBeFocused();

	await page.keyboard.press('ControlOrMeta+b');
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await expect(page.getByRole('menu')).toHaveCount(0);
	await expect(railRow(page, EXPLORE)).toBeFocused();
	await page.keyboard.press('ControlOrMeta+b');
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');
	await expect(railSwitch(page)).toBeFocused();

	// Its name, shown for the focus, lies over the header's own button beside it, which a press still reaches.
	await expect(tooltip(page, 'switch to')).toBeVisible();
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
});

test('a dataset’s panels are named where the window has the room and are icons where it has not, each saying what it is for on a hover, until the reader chooses', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(LETTERS);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	const reads = rail(page).getByRole('link', { name: 'Reads', exact: true });
	const why = 'What was read to show this, and how long it took';
	await reads.hover();
	await expect(tooltip(page, why)).toHaveText(why);
	// What a row is for lies over the panel beside it, whose control under it a press still reaches.
	const filters = toolbar(page, 'Results').getByRole('button', { name: 'Filters', exact: true });
	const control = (await filters.boundingBox())!;
	await rail(page).getByRole('link', { name: 'Results', exact: true }).hover();
	const said = tooltip(page, 'Search the items and list them');
	await expect(said).toBeVisible();
	const over = (await said.boundingBox())!;
	const middle = control.y + control.height / 2;
	expect(control.x + control.width / 2).toBeLessThan(over.x + over.width);
	expect(Math.abs(over.y + over.height / 2 - middle)).toBeLessThan(over.height / 2);
	await page.mouse.click(control.x + control.width / 2, middle);
	await expect(filters).toHaveAttribute('aria-expanded', 'true');
	// A plain table's rows are not searched, and its row does not say so.
	await page.goto('/datasets/archive~field%24survey');
	await rail(page).getByRole('link', { name: 'Rows', exact: true }).hover();
	await expect(tooltip(page, 'List the table’s rows, sorted and narrowed')).toBeVisible();
	await page.goto(LETTERS);

	await page.setViewportSize({ width: 1280, height: 720 });
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');
	await page.mouse.move(800, 500);
	await reads.hover();
	await expect(tooltip(page, why)).toContainText('Reads');

	// The reader's own choice stands at any width.
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await toggleRail(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.reload();
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');
	// An item's canvas keeps the width for its picture, at any width, and its own choice.
	await signIn(context, person('Annotator'));
	await page.goto(ITEM);
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');
});

test('the sidebar as icons is the switch, the switcher and the panels, each named by its tooltip, and the reader’s own choice holds on that kind of page, across a reload', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets');
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await page.goto('/datasets/lake~acme%24notes');
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');

	// As icons, every row keeps its name; a panel the dataset cannot feed says why on a hover.
	const panels = rail(page).getByRole('list', { name: 'Panels' });
	const graph = panels.locator('[aria-disabled="true"]', { hasText: 'Graph' });
	await graph.hover();
	await expect(tooltip(page, 'Graph')).toContainText(
		'Not available: this dataset declares no knowledge graph',
	);
	// The switcher is named by its tooltip, on a hover and on the keyboard's focus, and opens the same list.
	const switcher = rail(page).getByRole('combobox', { name: 'Dataset' });
	await page.mouse.move(800, 500);
	await switcher.hover();
	await expect(tooltip(page, 'Dataset: acme$notes · lake')).toBeVisible();
	await page.mouse.move(800, 500);
	await expect(tooltip(page, 'Dataset: acme$notes · lake')).toHaveCount(0);
	await railSwitch(page).focus();
	await page.keyboard.press('Tab');
	await expect(switcher).toBeFocused();
	await expect(tooltip(page, 'Dataset: acme$notes · lake')).toBeVisible();
	await switcher.click();
	await expect(page.getByRole('link', { name: 'All datasets' })).toBeVisible();
	await page.keyboard.press('Escape');

	// Opened by hand on a dataset, it stays open on datasets after a reload.
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await page.reload();
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	// Collapsed by hand on a page that starts it open, it stays collapsed on such pages after a reload, and the
	// datasets keep their own choice.
	await railRow(page, EXPLORE).click();
	await expect(page).toHaveURL(/\/datasets(\?|$)/);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await toggleRail(page);
	await page.reload();
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');
	await page.goto(LETTERS);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
});

test('a project’s sidebar is the switch, the project switcher with its recents and the six screens, the one shown marked, and one the reader may not use disabled with why', async ({
	page,
	context,
	consoleGuard,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/letters');
	await expect(rail(page).getByRole('combobox', { name: 'Project' })).toHaveText(/Letters/);
	await page.goto('/projects/sorting');
	await expect(railRow(page, ANNOTATE)).toHaveAttribute('aria-current', 'true');
	const switcher = rail(page).getByRole('combobox', { name: 'Project' });
	await expect(switcher).toHaveText(/Sorting/);
	const rows = rail(page).getByRole('list', { name: 'Screens' });
	await expect(rows.getByRole('listitem')).toHaveText([
		/Items/,
		/Label/,
		/Browse/,
		/Review/,
		/Settings/,
		/Publish/,
	]);
	await expect(rows.getByRole('listitem').locator('svg')).toHaveCount(6);
	await expect(rows.getByRole('link', { name: 'Items' })).toHaveAttribute('aria-current', 'page');

	await rows.getByRole('link', { name: 'Browse' }).click();
	await expect(page).toHaveURL(/tab=browse/);
	await expect(page.getByRole('heading', { level: 2, name: 'Browse' })).toBeVisible();
	await expect(rows.getByRole('link', { name: 'Browse' })).toHaveAttribute('aria-current', 'page');

	// An annotator reviews nothing: the row is no link, and says why as the Review screen does, on a hover and on the
	// keyboard's focus, named or as icons.
	await expect(rows.getByRole('link', { name: 'Review' })).toHaveCount(0);
	const review = rows.locator('[aria-disabled="true"]', { hasText: 'Review' });
	await expect(review).toHaveAccessibleDescription(
		"Reviewing is for this project's reviewers and managers.",
	);
	const reviewing = "Not available: Reviewing is for this project's reviewers and managers.";
	await review.hover();
	await expect(tooltip(page, reviewing)).toBeVisible();
	await page.mouse.move(800, 500);
	await expect(tooltip(page, reviewing)).toHaveCount(0);
	await review.focus();
	await expect(tooltip(page, reviewing)).toBeVisible();
	await toggleRail(page);
	await review.hover();
	await expect(tooltip(page, 'Review')).toContainText(reviewing);
	await toggleRail(page);

	// The project opened before is a recent, chosen from the switcher.
	await switcher.click();
	await expect(recents(page, 'projects')).toHaveText([/^Sorting/, /^Letters/]);
	await recents(page, 'projects').filter({ hasText: 'Letters' }).click();
	await expect(page).toHaveURL(/\/projects\/letters/);
	await expect(switcher).toHaveText(/Letters/);

	// A project the reader may no longer read is forgotten once its read is refused.
	consoleGuard.allowRefusal(
		403,
		/\/api\/annotator\/projects\/letters$/,
		'the project read refused, as for a reader whose role was taken away',
	);
	await page.route(/\/api\/annotator\/projects\/letters(\?|$)/, (route) =>
		route.fulfill({
			status: 403,
			contentType: 'application/problem+json',
			body: JSON.stringify({
				type: 'about:blank',
				title: 'Forbidden',
				status: 403,
				detail: 'no role',
			}),
		}),
	);
	await page.goto('/projects/letters');
	await switcher.click();
	await expect(recents(page, 'projects')).toHaveText([/^Sorting/]);
	await page.keyboard.press('Escape');
	await page.unrouteAll();

	// Its address opened directly shows the screen's own refusal, named as the row names it.
	await page.goto('/projects/sorting?tab=review');
	await expect(page.getByRole('heading', { level: 2, name: 'Review' })).toBeVisible();
	await expect(page.getByTestId('review-not-yours')).toHaveText(
		"Reviewing is for this project's reviewers and managers.",
	);
});

test('the command palette goes from any page to a screen, a recent place or any dataset or project by its name, and asks nothing before it is opened', async ({
	page,
	context,
}) => {
	const who = person('Annotator');
	await signIn(context, who);
	await page.goto('/projects/letters');
	await expect(rail(page).getByRole('list', { name: 'Screens' })).toBeVisible();
	const listed = async () =>
		(await callsOf(page, who)).filter((c) => c.path === '/api/datasets').length;
	expect(await listed()).toBe(0);

	// By its key, over the project's own screens; Escape closes it and gives the focus back.
	const opener = page.getByRole('button', { name: /^Go to…/ });
	await opener.focus();
	await page.keyboard.press('Control+k');
	const palette = page.getByRole('dialog', { name: 'Go to' });
	await expect(palette.getByRole('option', { name: 'Settings' })).toBeVisible();
	await expect(palette.getByRole('option', { name: /^Review/ })).toHaveAttribute(
		'aria-disabled',
		'true',
	);
	await page.keyboard.press('Escape');
	await expect(palette).toHaveCount(0);
	await expect(opener).toBeFocused();

	// A dataset by part of its id, then a project by its title, each by Enter.
	await opener.click();
	const search = palette.getByRole('combobox');
	await expect(search).toBeFocused();
	await page.keyboard.type('acme$mem');
	await expect(palette.getByRole('option')).toHaveCount(1);
	await expect(palette.getByRole('option')).toHaveAttribute('aria-selected', 'true');
	await page.keyboard.press('Enter');
	await expect(page).toHaveURL(/\/datasets\/lake~acme%24memos/);
	await expect(palette).toHaveCount(0);
	await page.keyboard.press('Control+k');
	await expect(search).toBeFocused();
	await page.keyboard.type('sorting');
	const sorting = palette.getByRole('option', { name: /^Sorting/ });
	// The first place that matches is the one Enter goes to.
	await expect(sorting).toHaveAttribute('aria-selected', 'true');
	await page.keyboard.press('Enter');
	await expect(page).toHaveURL(/\/projects\/sorting/);
	// Read when it opened, and again only for a later opening of it.
	expect(await listed()).toBeGreaterThan(0);
});
