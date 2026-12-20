import { expect, test, person, signIn } from './session';
import { EXPLORE, rail, railRow, railState, toggleRail, viewAction } from './rail';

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

test('a canvas page starts the rail as icons whose menu reaches the dataset’s rows, and the reader’s own choice holds on that kind of page, across a reload', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets');
	await expect(railState(page)).toHaveAttribute('data-state', 'expanded');
	await page.goto(LETTERS);
	await expect(railState(page)).toHaveAttribute('data-state', 'collapsed');

	// As icons, the dataset's rows are a menu to the side of their own button.
	await rail(page).getByRole('button', { name: 'The dataset lake~acme$letters' }).click();
	await page.getByRole('menu').getByRole('menuitem', { name: 'Graph' }).click();
	await expect(page.getByRole('tab', { name: /^Graph/ })).toHaveAttribute('aria-selected', 'true');
	await expect(page).toHaveURL(/panel=graph/);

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

test('inside a dataset the rail lists its panels and saved views, each opening what it names, and sends what the search lists to a project', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	await toggleRail(page);
	const rows = rail(page).getByRole('list', { name: 'The dataset lake~acme$letters' });

	// A panel's row brings it in front, as the dock's own menu does, and the address carries it.
	const tree = rows.getByRole('link', { name: 'Tree', exact: true });
	await tree.click();
	await expect(page.getByRole('tab', { name: /^Tree/ })).toHaveAttribute('aria-selected', 'true');
	await expect(page).toHaveURL(/panel=tree/);
	await expect(tree).toHaveAttribute('aria-current', 'true');

	// A view saved from the bar above the dock is listed in the rail, and applied from there.
	await page.getByRole('button', { name: 'New view' }).click();
	await page.getByLabel('View name').fill('Tree first');
	await page.getByLabel('View name').press('Enter');
	const saved = rows.getByRole('button', { name: 'Tree first', exact: true });
	await expect(saved).toHaveAttribute('aria-current', 'true');
	await page.getByRole('button', { name: 'Close Tree' }).click();
	await expect(page.getByRole('tab', { name: /^Tree/ })).toHaveCount(0);
	await saved.click();
	await expect(page.getByRole('tab', { name: /^Tree/ })).toHaveAttribute('aria-selected', 'true');

	// Another view is shared and deleted from its own row's menu, by keyboard, and what is on screen stays as it is.
	await page.getByRole('button', { name: 'New view' }).click();
	await page.getByLabel('View name').fill('Graph too');
	await page.getByLabel('View name').press('Enter');
	await page.getByRole('button', { name: 'Close Tree' }).click();
	const tabs = async (): Promise<string[]> => page.getByRole('tab').allInnerTexts();
	const arranged = await tabs();
	const actions = rail(page).getByRole('button', { name: 'Actions for Tree first', exact: true });
	await actions.focus();
	await page.keyboard.press('Enter');
	await expect(
		page.getByRole('menuitemcheckbox', { name: 'Tree first: the default view' }),
	).toHaveAttribute('aria-checked', 'false');
	await page.getByRole('menu').getByLabel('Share Tree first', { exact: true }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Shared: Tree first.' })).toBeVisible();
	await viewAction(page, 'lake~acme$letters', 'Actions for Tree first', 'Delete Tree first');
	await expect(saved).toHaveCount(0);
	expect(await tabs()).toEqual(arranged);
	await expect(rows.getByRole('button', { name: 'Graph too', exact: true })).toHaveAttribute(
		'aria-current',
		'true',
	);

	// Sending to a project takes what the search lists: with nothing listed, the panel says what to do first.
	const search = page.getByRole('searchbox', { name: /this dataset/ });
	await rows.getByRole('button', { name: 'Send to a project' }).click();
	await expect(
		page.getByRole('status').filter({ hasText: 'then send what is listed' }),
	).toBeVisible();
	await expect(search).toBeFocused();
	await search.fill('harbour');
	await search.press('Enter');
	await expect(
		page.getByRole('list', { name: 'Search results' }).getByRole('listitem').first(),
	).toBeVisible();
	await rows.getByRole('button', { name: 'Send to a project' }).click();
	await expect(page.getByRole('dialog')).toBeVisible();
});

test('inside a project the rail lists its screens, the one shown marked, and one the reader may not use disabled with why', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/sorting');
	const rows = rail(page).getByRole('list', { name: 'The project Sorting' });
	await expect(rows.getByRole('link', { name: 'Items' })).toHaveAttribute('aria-current', 'page');

	await rows.getByRole('link', { name: 'Browse' }).click();
	await expect(page).toHaveURL(/tab=browse/);
	await expect(page.getByRole('heading', { level: 2, name: 'Browse' })).toBeVisible();
	await expect(rows.getByRole('link', { name: 'Browse' })).toHaveAttribute('aria-current', 'page');

	// An annotator reviews nothing: the row is no link, and says why as the Review screen does.
	await expect(rows.getByRole('link', { name: 'Review' })).toHaveCount(0);
	const review = rows.locator('[aria-disabled="true"]', { hasText: 'Review' });
	await expect(review).toHaveAccessibleDescription(
		"Reviewing is for this project's reviewers and managers.",
	);
	// Its address opened directly shows the screen's own refusal, named as the row names it.
	await page.goto('/projects/sorting?tab=review');
	await expect(page.getByRole('heading', { level: 2, name: 'Review' })).toBeVisible();
	await expect(page.getByTestId('review-not-yours')).toHaveText(
		"Reviewing is for this project's reviewers and managers.",
	);
});
