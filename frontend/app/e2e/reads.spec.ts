import type { Locator, Page } from '@playwright/test';
import { expect, person, signIn, slowly, test } from './session';
import { footer, shown, slowLoad, toolbar } from './panel';
import { popOut } from './popout';
import { rail } from './rail';

// What the page read, as a panel of the dataset's dock (`#lib/dock/panels/ReadsPanel.svelte`): each answer's own summary
// (`read-summary.ts` says one for a search and a page of documents), collected by the app's one fetch seam.

const LETTERS = '/datasets/lake~acme%24letters';
const SEARCH = /\/api\/search\/api\/search\?/;

const list = (page: Page): Locator => page.getByRole('table', { name: 'What this page loaded' });
/** The listed read called `name`, the latest of them. */
const read = (page: Page, name: string): Locator =>
	list(page)
		.getByRole('row')
		.filter({ has: page.getByRole('button', { name: `What ${name} read`, exact: true }) })
		.first();

async function search(page: Page, words: string): Promise<void> {
	const box = page.locator('input[data-dataset-search]');
	await box.fill(words);
	await box.press('Enter');
}

test('a panel that took a second or more says how long, which opens the list of what was loaded, each with its tables, versions, rows, bytes and time; a reload starts it again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.clock.install();
	await page.goto(LETTERS);
	await expect(page.getByRole('list', { name: 'Documents' })).toBeVisible();
	// Asked and answered while the page's clock stands: however busy the host is, it took no time.
	await page.clock.pauseAt(Date.now() + 10_000);
	await search(page, 'harvest');
	await expect(
		page.getByRole('list', { name: 'Search results' }).getByRole('listitem'),
	).toHaveCount(1);
	await page.clock.resume();
	await expect(shown(page, 'Results')).toHaveText('1 result in 1 document');
	await expect(slowLoad(page, 'Results')).toHaveCount(0);
	await slowly(page, SEARCH, 1_500, () => search(page, 'harbour'));

	await slowLoad(page, 'Results')
		.filter({ hasText: /^Took \d\.\d s$/ })
		.click();
	await expect(page.locator('[data-dock-panel="reads"]')).toBeFocused();
	await expect(page).toHaveURL(/panel=reads/);
	await page.getByRole('button', { name: 'Maximize Load times' }).click();

	const documents = read(page, 'Documents');
	await expect(documents).toContainText('Rows 1 to 24');
	await expect(documents.getByRole('cell')).toHaveText([
		/^\s*documents\s*v\d+\s*$/,
		'3',
		'14 KB',
		/\d m?s/,
	]);
	// A search's bytes, which nothing counts, are said not to be known.
	await expect(read(page, 'Search')).toContainText('Not known');

	await page.reload();
	await expect(read(page, 'Search')).toBeVisible();
	await expect(read(page, 'Documents')).toHaveCount(0);
});

test('a read a bound cut names the bound, one still running says so, and one refused says why', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(400, SEARCH, 'the search that is refused');
	await signIn(context, person('Ada'));
	let answer = (): void => {};
	await page.route(SEARCH, async (route) => {
		if (new URL(route.request().url()).searchParams.get('q') === 'refused') {
			await route.fulfill({
				status: 400,
				contentType: 'application/problem+json',
				body: JSON.stringify({ title: 'Bad Request', detail: 'the filter names no column' }),
			});
			return;
		}
		const response = await route.fetch();
		const headers = response.headers();
		const said = JSON.parse(headers['x-read-summary'] ?? '{}') as object;
		await new Promise<void>((resolve) => (answer = resolve));
		const cut = [{ bound: 'hits a search ranks', value: '1,000' }];
		await route.fulfill({
			response,
			headers: {
				...headers,
				'x-read-summary': JSON.stringify({ ...said, asked: 'the best 1,000', cut }),
			},
		});
	});
	await page.goto(`${LETTERS}?panel=reads`);
	await expect(read(page, 'Documents')).toBeVisible();

	await search(page, 'harbour');
	await expect(read(page, 'Search')).toContainText('Waiting for the answer');
	await expect(shown(page, 'Load times')).toContainText('1 running');
	answer();
	await expect(read(page, 'Search')).toContainText('Cut: hits a search ranks, 1,000');

	await search(page, 'refused');
	await expect(read(page, 'Search')).toContainText('The filter names no column');
});

test('the list is narrowed by panel, unfolds to the whole of a read by the keyboard, and is copied as text and cleared', async ({
	page,
	context,
}) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	// From the sidebar, as any panel.
	await rail(page).getByRole('link', { name: 'Load times', exact: true }).click();
	await expect(read(page, 'Documents')).toBeVisible();
	await search(page, 'harbour');
	await expect(read(page, 'Search')).toContainText('by keyword');

	const unfold = page.getByRole('button', { name: 'What Search read', exact: true });
	await unfold.press('Enter');
	await expect(unfold).toHaveAttribute('aria-expanded', 'true');
	const detail = page.getByTestId('read-detail');
	await expect(detail).toContainText('lake~acme$letters$chunks');
	await expect(detail).toContainText('doc_id, title');
	await expect(detail).toContainText('/api/search');
	await unfold.press('Enter');
	await expect(detail).toHaveCount(0);

	await toolbar(page, 'Load times').getByRole('button', { name: 'Every panel' }).click();
	await page.getByRole('menuitemradio', { name: /^Results/ }).click();
	await expect(read(page, 'Tables and versions')).toHaveCount(0);
	await expect(read(page, 'Search')).toBeVisible();

	await toolbar(page, 'Load times').getByRole('button', { name: 'Copy as text' }).click();
	await expect(toolbar(page, 'Load times').getByRole('button', { name: 'Copied' })).toBeVisible();
	const copied = await page.evaluate(() => navigator.clipboard.readText());
	expect(copied).toContain('“harbour” by keyword, the best 100\n    lake~acme$letters$chunks v');

	await toolbar(page, 'Load times').getByRole('button', { name: 'Clear' }).click();
	await expect(page.getByText('Nothing loaded yet')).toBeVisible();
	await expect(footer(page, 'Load times')).toHaveCount(0);
});

test('every load is called by what it asked for, never by its address: one for a card of the gallery and one of an entity too', async ({
	page,
	context,
}) => {
	const addressed = list(page).getByRole('button', { name: /\// });
	await signIn(context, person('Ada'));
	await page.goto('/datasets');
	await page.getByRole('link', { name: /acme\$films/ }).click();
	await rail(page).getByRole('link', { name: 'Load times', exact: true }).click();
	await expect(read(page, 'Summary for its card')).toBeVisible();
	await expect(addressed).toHaveCount(0);

	await page.goto(`${LETTERS}?entity=Entity%3Aa000000000000001&panel=reads`);
	await expect(read(page, 'Entity')).toBeVisible();
	await expect(addressed).toHaveCount(0);
});

test('a popped-out list goes on listing what the page reads', async ({ page, context }) => {
	await signIn(context, person('Ada'));
	await page.goto(`${LETTERS}?panel=reads`);
	await expect(read(page, 'Documents')).toBeVisible();
	const popup = await popOut(page, 'Load times');
	await expect(read(popup, 'Documents')).toBeVisible();

	await search(page, 'harbour');

	await expect(read(popup, 'Search')).toBeVisible();
	await popup.close();
});
