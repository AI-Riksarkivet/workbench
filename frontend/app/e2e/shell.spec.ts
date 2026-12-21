import type { Locator, Page } from '@playwright/test';
import { expect, test, person, signIn } from './session';
import { ANNOTATE, EXPLORE, rail, railRow, railState, toggleRail } from './rail';

// The app's shell on the built app: its one navigation, the rail, and how it follows where the reader is. Run in the
// `webgpu` project (`playwright.config.ts`), Chromium's new headless mode, where page transitions run as in a person's
// browser: it is across one that a rail row's tooltip came back, and the headless shell runs none.

const LETTERS = '/datasets/lake~acme%24letters';

test('a rail row’s tooltip does not open over the page its click went to, under the pointer resting on it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	// The page's clock is the spec's to run past the tooltip's delay, rather than waiting it out.
	await page.clock.install();
	await page.goto('/projects/sorting');
	// The rail as icons, where its rows' names are tooltips: a project's page opens it, so the reader collapses it.
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');

	await railRow(page, EXPLORE).click();
	await expect(page).toHaveURL(/\/datasets/);
	// The tooltip a hover opens does so on a delay: it is read once that has long passed, the pointer not moved.
	await page.clock.runFor(1500);

	const shown = page.locator('[data-slot="tooltip-content"]').filter({ visible: true });
	await expect(shown).toHaveCount(0);
	// Once the pointer moves on, the rail's names show again on a hover.
	await page.mouse.move(600, 400);
	await railRow(page, EXPLORE).hover();
	await expect(shown).toHaveText(EXPLORE);
});

test('a rail row’s tooltip that the navigation it starts opens and closes at once leaves nothing behind reading it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A map of the harbour/ })
		.click();
	await expect(
		page
			.getByRole('region', { name: 'Player' })
			.getByRole('heading', { name: 'A map of the harbour' }),
	).toBeVisible();

	await railRow(page, EXPLORE).click();
	await expect(page).toHaveURL(/\/datasets(\?|$)/);
	// The pointer and the focus move on over the new page. A dismissable layer of the tooltip registered after the
	// tooltip was destroyed would read its destroyed component on each of these (Svelte's `derived_inert`), which the
	// suite's console guard fails the test on.
	await page.mouse.move(600, 400);
	await page.mouse.down();
	await page.mouse.up();
	await page.keyboard.press('Tab');
	await page.keyboard.press('Tab');
	await expect(rail(page)).toBeVisible();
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
		'Atlas',
		'Graph',
		'Tree',
	]);
	await expect(panels.getByRole('link').locator('svg')).toHaveCount(5);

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
	// The dock's menu reaches both: the description, and the send once something is listed.
	const menu = page.getByRole('button', { name: 'Open a panel' }).first();
	await menu.click();
	await expect(
		page.getByRole('menuitem', { name: 'Send to a project' }),
	).toHaveAccessibleDescription(
		'Search, or select a region of the atlas, then send what is listed to a project.',
	);
	await page.getByRole('menuitem', { name: 'Description' }).click();
	await expect(page.getByRole('dialog', { name: 'How this dataset is described' })).toBeVisible();
	await page.keyboard.press('Escape');
	const search = page.getByRole('searchbox', { name: /this dataset/ });
	await search.fill('harbour');
	await search.press('Enter');
	await expect(
		page.getByRole('list', { name: 'Search results' }).getByRole('listitem').first(),
	).toBeVisible();
	await menu.click();
	await page.getByRole('menuitem', { name: 'Send to a project' }).click();
	await expect(page.getByRole('dialog')).toBeVisible();
});

test('the bar’s Saved views menu applies a view and marks it, makes one the default and deletes one, by keyboard, leaving the screen as arranged', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	const menu = page.getByRole('button', { name: 'Saved views', exact: true });
	const listed = (name: string): Locator =>
		page.getByRole('menu').getByRole('menuitem', { name: new RegExp(`^${name}`) });

	// A view saved from the bar is listed, applied and marked so; chosen again, it brings back what it holds.
	await page.getByRole('button', { name: 'Open a panel' }).first().click();
	await page.getByRole('menuitem', { name: /^Tree/ }).click();
	await page.getByRole('button', { name: 'New view' }).click();
	await page.getByLabel('View name').fill('Tree first');
	await page.getByLabel('View name').press('Enter');
	await menu.click();
	await expect(listed('Tree first')).toHaveAttribute('aria-current', 'true');
	await expect(listed('Tree first').getByLabel('applied')).toBeVisible();
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'Close Tree' }).click();
	await expect(page.getByRole('tab', { name: /^Tree/ })).toHaveCount(0);
	await menu.click();
	await listed('Tree first').click();
	await expect(page.getByRole('tab', { name: /^Tree/ })).toHaveAttribute('aria-selected', 'true');

	// Another view; the first is made the default and deleted from the menu by keyboard, and what is on screen stays.
	await page.getByRole('button', { name: 'New view' }).click();
	await page.getByLabel('View name').fill('Graph too');
	await page.getByLabel('View name').press('Enter');
	await page.getByRole('button', { name: 'Close Tree' }).click();
	const tabs = async (): Promise<string[]> => page.getByRole('tab').allInnerTexts();
	const arranged = await tabs();
	await menu.focus();
	await page.keyboard.press('Enter');
	const byDefault = page.getByRole('menuitemcheckbox', { name: 'Make default: Tree first' });
	await expect(byDefault).toHaveAttribute('aria-checked', 'false');
	await expect(byDefault).toHaveText('Make default');
	// The menu takes the focus, its arrows move it, and Enter does the focused act.
	const first = page.getByRole('menu').locator('[role^="menuitem"]').first();
	await expect(first).toBeFocused();
	await page.keyboard.press('ArrowDown');
	await expect(page.getByRole('menu').locator('[role^="menuitem"]').nth(1)).toBeFocused();
	await byDefault.focus();
	await page.keyboard.press('Enter');
	await menu.focus();
	await page.keyboard.press('Enter');
	const isDefault = page.getByRole('menuitemcheckbox', { name: 'Default: Tree first' });
	await expect(isDefault).toHaveAttribute('aria-checked', 'true');
	await expect(isDefault).toHaveText('Default');
	const remove = page.getByRole('menu').getByLabel('Delete Tree first', { exact: true });
	await remove.focus();
	await page.keyboard.press('Enter');
	await menu.click();
	await expect(listed('Tree first')).toHaveCount(0);
	await expect(listed('Graph too')).toHaveAttribute('aria-current', 'true');
	await page.keyboard.press('Escape');
	expect(await tabs()).toEqual(arranged);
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
	await expect(railRow(page, EXPLORE)).toBeVisible();
	await expect(railRow(page, ANNOTATE)).toBeVisible();
	const panels = rail(page).getByRole('list', { name: 'Panels' });
	const graph = panels.locator('[aria-disabled="true"]', { hasText: 'Graph' });
	await graph.hover();
	await expect(tooltip(page, 'Graph: this dataset declares no knowledge graph')).toBeVisible();
	// The switcher is named by its tooltip, on a hover and on the keyboard's focus, and opens the same list.
	const switcher = rail(page).getByRole('combobox', { name: 'Dataset' });
	await page.mouse.move(800, 500);
	await switcher.hover();
	await expect(tooltip(page, 'Dataset: acme$notes · lake')).toBeVisible();
	await page.mouse.move(800, 500);
	await expect(tooltip(page, 'Dataset: acme$notes · lake')).toHaveCount(0);
	await railRow(page, ANNOTATE).focus();
	await page.keyboard.press('Tab');
	await expect(switcher).toBeFocused();
	await expect(tooltip(page, 'Dataset: acme$notes · lake')).toBeVisible();
	await switcher.click();
	await expect(page.getByRole('link', { name: 'All datasets' })).toBeVisible();
	await page.keyboard.press('Escape');

	// Opened by hand on a canvas, it stays open on the canvas after a reload.
	await toggleRail(page);
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await page.reload();
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	// Collapsed by hand on a page that starts it open, it stays collapsed on such pages after a reload, and the
	// canvas keeps its own choice.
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

	// An annotator reviews nothing: the row is no link, and says why as the Review screen does, under the list and,
	// as icons, on a hover.
	await expect(rows.getByRole('link', { name: 'Review' })).toHaveCount(0);
	const review = rows.locator('[aria-disabled="true"]', { hasText: 'Review' });
	await expect(review).toHaveAccessibleDescription(
		"Reviewing is for this project's reviewers and managers.",
	);
	await expect(
		rail(page).getByText("Review: Reviewing is for this project's reviewers and managers."),
	).toBeVisible();
	await toggleRail(page);
	await review.hover();
	await expect(
		tooltip(page, "Review: Reviewing is for this project's reviewers and managers."),
	).toBeVisible();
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
