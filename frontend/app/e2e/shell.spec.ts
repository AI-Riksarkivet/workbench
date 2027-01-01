import type { Locator, Page } from '@playwright/test';
import { callsOf, expect, test, person, signIn } from './session';
import {
	DATA,
	HOME,
	panelRow,
	openItems,
	rail,
	railRow,
	railState,
	slid,
	toggleRail,
	WORK,
} from './rail';
import { footer, openPanel } from './panel';

// The app's shell on the built app: its one navigation, the rail, and how it follows where the reader is. Run in the
// `webgpu` project (`playwright.config.ts`), Chromium's new headless mode, where page transitions run as in a person's
// browser, which the headless shell runs none of.

const LETTERS = '/datasets/lake~acme%24letters';
/** An item's labeling canvas, whose rail starts as icons. */
const ITEM = '/projects/pages/tasks/pages-t1';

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
	const settings = rail(page).getByRole('link', { name: 'Settings', exact: true });
	const box = await settings.boundingBox();
	if (!box) throw new Error('the row has no box');
	await settings.click();
	await expect(page).toHaveURL(/\/projects\/pages\?.*tab=settings/);
	// What lies over the rail for a moment, as a change of page may, has the row see the pointer leave and come back
	// though it never moved, and a row that is an icon opens its tooltip at once.
	const rest = () => page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	const cover = await page.evaluateHandle(() => {
		const over = document.createElement('div');
		over.style.cssText = 'position: fixed; inset: 0; z-index: 9999';
		document.body.append(over);
		return over;
	});
	await rest();
	await expect(settings).toHaveAttribute('data-state', 'closed');
	await cover.evaluate((over) => over.remove());
	await rest();
	await expect(settings).toHaveAttribute('data-state', /open/);
	const shown = page.locator('[data-slot="tooltip-content"]').filter({ visible: true });
	await expect(shown).toHaveCount(0);
	// Once the pointer moves on, the rail's names show again on a hover.
	await page.mouse.move(600, 400);
	await settings.hover();
	await expect(shown).toContainText('Settings');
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

test('a dataset’s sidebar is the menu, the dataset switcher and the panels, each with its icon, and nothing else', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');

	// The menu: Data marked as where the reader is.
	await expect(rail(page).getByRole('list', { name: 'Places' }).getByRole('link')).toHaveText([
		HOME,
		DATA,
		WORK,
	]);
	await expect(railRow(page, DATA)).toHaveAttribute('aria-current', 'true');
	await expect(railRow(page, WORK)).not.toHaveAttribute('aria-current');
	// The switcher names the open dataset and its source, its id the tooltip.
	const switcher = rail(page).getByRole('combobox', { name: 'Dataset' });
	await expect(switcher).toHaveText(/^\s*Letters\s*Lake\s*$/);
	await expect(switcher).toHaveAttribute('title', 'lake~acme$letters');
	// The panels under what they are of, each drawn with its icon.
	for (const [heading, names] of [
		['All items', ['Results', 'Atlas', 'Graph', 'Tree']],
		['Tables', ['Query', 'Schema']],
	] as const) {
		await expect(rail(page).getByText(heading, { exact: true })).toBeVisible();
		const links = rail(page).getByRole('list', { name: heading }).getByRole('link');
		await expect(links).toHaveText([...names]);
		await expect(links.locator('svg')).toHaveCount(names.length);
	}

	// What shows the item selected opens with the selection, and the load times from a slow panel: neither is a place.
	await expect(rail(page).getByText('Selected item', { exact: true })).toHaveCount(0);
	await expect(panelRow(page, 'Load times')).toHaveCount(0);

	// A panel's row brings it in front with the focus, as the dock's own menu does, and the address carries it; a row
	// whose panel is already in front moves the focus to it.
	const tree = panelRow(page, 'Tree');
	await tree.click();
	await expect(page.getByRole('tab', { name: /^Tree/ })).toHaveAttribute('aria-selected', 'true');
	await expect(page).toHaveURL(/panel=tree/);
	await expect(tree).toHaveAttribute('aria-current', 'true');
	await focusedIn(page, 'Tree');
	await panelRow(page, 'Results').click();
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
	for (const name of ['Query', 'Schema', 'Load times']) {
		await openPanel(page, name);
		await expect(page.getByRole('tab', { name, exact: true })).toBeInViewport({ ratio: 0.95 });
	}
	// A dock made narrower, by the sidebar slid open beside it, goes on showing it.
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await slid(page);
	await expect(page.getByRole('tab', { name: 'Load times', exact: true })).toBeInViewport({
		ratio: 0.95,
	});
});

test('a dataset opened before is chosen from the switcher’s recents, by a click or by its name and Enter, without the Datasets page', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24maps');
	await expect(rail(page).getByRole('combobox', { name: 'Dataset' })).toHaveText(/Maps/);
	await page.goto(LETTERS);
	await toggleRail(page);
	const switcher = rail(page).getByRole('combobox', { name: 'Dataset' });
	await expect(switcher).toHaveText(/Letters/);

	const went: string[] = [];
	page.on('framenavigated', (frame) => went.push(new URL(frame.url()).pathname));
	await switcher.click();
	const options = recents(page, 'datasets');
	// Most recent first; the way to every dataset is a link under the list, not one of its rows.
	await expect(options).toHaveText([/^\s*Letters/, /^\s*Maps/]);
	await expect(page.getByRole('link', { name: 'All datasets' })).toBeVisible();
	await expect(page.getByRole('status').filter({ hasText: 'available' })).toHaveText(
		'2 recent datasets available.',
	);
	await options.filter({ hasText: 'Maps' }).click();
	await expect(page).toHaveURL(/\/datasets\/lake~acme%24maps/);
	await expect(switcher).toHaveText(/Maps/);

	// A name typed and Enter opens that dataset; a text that matches none is said so, shown and aloud in the same words, and Enter does nothing.
	await switcher.click();
	const field = page.getByRole('combobox', { name: 'Search recent datasets' });
	await field.fill('nothing like it');
	await expect(page.getByText('No recent dataset matches “nothing like it”.')).toHaveCount(2);
	await expect(options).toHaveCount(0);
	await field.press('Enter');
	await expect(page).toHaveURL(/\/datasets\/lake~acme%24maps/);
	await field.fill('letters');
	await expect(options).toHaveText([/^\s*Letters/]);
	await expect(options.first()).toHaveAttribute('aria-selected', 'true');
	await field.press('Enter');
	await expect(page).toHaveURL(/\/datasets\/lake~acme%24letters/);
	await expect(switcher).toHaveText(/Letters/);
	expect(went.filter((path) => path === '/datasets')).toEqual([]);

	// On the list page nothing is chosen, and the recents are still offered.
	await railRow(page, DATA).click();
	await expect(page).toHaveURL(/\/datasets(\?|$)/);
	await expect(railRow(page, DATA)).toHaveAttribute('aria-current', 'page');
	await expect(switcher).toHaveText(/Choose a dataset/);
	await switcher.click();
	await expect(options).toHaveText([/^\s*Letters/, /^\s*Maps/]);
});

test('a dataset’s panels are named where the window has the room and are icons where it has not, each saying what it is for on a hover, until the reader chooses', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(LETTERS);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	const schema = panelRow(page, 'Schema');
	const why = 'The tables, their columns and how they join';
	await schema.hover();
	await expect(tooltip(page, why)).toHaveText(why);
	// What a row is for lies over the panel beside it, and takes no press meant for what is under it.
	await panelRow(page, 'Results').hover();
	const said = tooltip(page, 'Search the items and list them');
	await expect(said).toBeVisible();
	expect(
		await said.evaluate((el) => {
			const { x, y, width, height } = el.getBoundingClientRect();
			const under = document.elementFromPoint(x + width / 2, y + height / 2);
			return { ofTheTooltip: el.contains(under), ofTheDock: under?.closest('main') !== null };
		}),
	).toEqual({ ofTheTooltip: false, ofTheDock: true });
	// A plain table's items are its rows, which are not searched.
	await page.goto('/datasets/archive~field%24survey');
	await expect(rail(page).getByRole('list', { name: 'All rows' })).toBeVisible();
	await panelRow(page, 'Rows').hover();
	await expect(tooltip(page, 'List the table’s rows, sorted and narrowed')).toBeVisible();
	await page.goto(LETTERS);

	await page.setViewportSize({ width: 1280, height: 720 });
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');
	await page.mouse.move(800, 500);
	await schema.hover();
	await expect(tooltip(page, why)).toContainText('Schema');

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

test('the sidebar as icons is the menu, the switcher and the panels, each named by its tooltip, and the reader’s own choice holds on that kind of page, across a reload', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets');
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await page.goto('/datasets/lake~acme%24notes');
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');

	// As icons, every row keeps its name, which a hover shows; a panel the dataset cannot feed says why on a hover.
	await railRow(page, WORK).hover();
	await expect(tooltip(page, WORK)).toBeVisible();
	const graph = rail(page).locator('[aria-disabled="true"]', { hasText: 'Graph' });
	await graph.hover();
	await expect(tooltip(page, 'Graph')).toContainText(
		'Not available: this dataset declares no knowledge graph',
	);
	// The switcher is named by its tooltip, on a hover and on the keyboard's focus, and opens the same list.
	const switcher = rail(page).getByRole('combobox', { name: 'Dataset' });
	await page.mouse.move(800, 500);
	await switcher.hover();
	await expect(tooltip(page, 'Dataset: Notes · Lake')).toBeVisible();
	await page.mouse.move(800, 500);
	await expect(tooltip(page, 'Dataset: Notes · Lake')).toHaveCount(0);
	await railRow(page, WORK).focus();
	await page.keyboard.press('Tab');
	await expect(switcher).toBeFocused();
	await expect(tooltip(page, 'Dataset: Notes · Lake')).toBeVisible();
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
	await railRow(page, DATA).click();
	await expect(page).toHaveURL(/\/datasets(\?|$)/);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await toggleRail(page);
	await page.reload();
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');
	await page.goto(LETTERS);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
});

test('a project’s sidebar is the menu, the project switcher with its recents and the screens, the one shown marked', async ({
	page,
	context,
	consoleGuard,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/letters');
	await expect(rail(page).getByRole('combobox', { name: 'Project' })).toHaveText(/Letters/);
	await page.goto('/projects/sorting');
	await expect(railRow(page, WORK)).toHaveAttribute('aria-current', 'true');
	const switcher = rail(page).getByRole('combobox', { name: 'Project' });
	await expect(switcher).toHaveText(/Sorting/);
	const rows = rail(page).getByRole('list', { name: 'Screens' });
	await expect(rows.getByRole('listitem')).toHaveText([/Items/, /Settings/, /Publish/]);
	await expect(rows.getByRole('listitem').locator('svg')).toHaveCount(3);
	await expect(rows.getByRole('link', { name: 'Items' })).toHaveAttribute('aria-current', 'page');

	// Whichever way the items are looked at, they are the one row; a review is not offered to who may give none.
	const views = page.getByRole('radiogroup', { name: 'Which items' }).getByRole('radio');
	await expect(views).toHaveText([/^To label/, /^Labeled/, /^All/]);
	await openItems(page, 'Labeled');
	await expect(page).toHaveURL(/tab=browse/);
	await expect(rows.getByRole('link', { name: 'Items' })).toHaveAttribute('aria-current', 'page');
	await rows.getByRole('link', { name: 'Settings' }).click();
	await expect(page.getByRole('heading', { level: 2, name: 'Settings' })).toBeVisible();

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

	// An address of a view they are not offered opens on what waits for them, and one who only looks sees every item.
	await page.goto('/projects/sorting?tab=review');
	await expect(page).toHaveURL(/\/projects\/sorting\?tab=label$/);
	await signIn(context, person('Viewer'));
	await page.goto('/projects/sorting?tab=label');
	await expect(page).toHaveURL(/\/projects\/sorting\?tab=items$/);
	await expect(page.getByRole('radiogroup', { name: 'Which items' }).getByRole('radio')).toHaveText(
		[/^All/],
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
	// The menu's places, by the menu's words, and the other views of the project's items.
	await page.keyboard.type('work');
	await expect(palette.getByRole('option', { name: /^Work/ })).toBeVisible();
	await page.keyboard.press('Control+a');
	await page.keyboard.type('labeled');
	await expect(palette.getByRole('option', { name: 'Labeled' })).toBeVisible();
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
