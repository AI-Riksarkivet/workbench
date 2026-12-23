import { readFile } from 'node:fs/promises';
import type { Locator, Page } from '@playwright/test';
import { expect, person, signIn, test } from './session';
import { footer, openMore, shown, toolbar } from './panel';
import { popOut } from './popout';
import { EXPLORE, rail, switchTo } from './rail';
import { BIG, FOREVER, NONE } from './mock-query';

// Read-only SQL over the open dataset's tables, as a panel of its dock (`#lib/dock/panels/QueryPanel.svelte`). The stand-in
// viewer runs no SQL (`mock-query.ts`); what the door answers and refuses is the viewer's own suite's.

// Documents and their chunks and no other table, so the tables' list stands unfolded.
const REELS = '/datasets/lake~acme%24reels';
const DOOR = /\/api\/datasets\/[^/]+\/query/;

const panel = (page: Page): Locator => page.locator('[data-dock-panel="query"]');
const editor = (page: Page): Locator => page.getByRole('textbox', { name: 'SQL' });
const answer = (page: Page): Locator =>
	page.getByRole('table', { name: 'What the query answered' });
const button = (page: Page, name: string): Locator =>
	panel(page).getByRole('button', { name, exact: true });

async function openAlone(page: Page): Promise<void> {
	await page.goto(`${REELS}?panel=query`);
	await page.getByRole('button', { name: 'Maximize Query' }).click();
}

async function run(page: Page, sql: string): Promise<void> {
	await editor(page).fill(sql);
	await editor(page).press('Control+Enter');
}

test('the panel opens on a query made of the dataset’s own tables, which Ctrl+Enter runs; its rows are typed, counted, downloaded and listed as a read, and it is in no address', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(REELS);
	await rail(page).getByRole('link', { name: 'Query', exact: true }).click();
	await expect(panel(page)).toBeFocused();
	await expect(editor(page)).toHaveValue(/^SELECT doc_id, count\(\*\) AS n\nFROM chunks\n/);

	const asked = page.waitForRequest(DOOR);
	await editor(page).press('Control+Enter');
	const request = await asked;
	expect(new URL(request.url()).searchParams.getAll('at')).toContainEqual(
		expect.stringMatching(/^chunks@2@/),
	);
	await expect(answer(page).getByRole('columnheader')).toHaveText([/^Row$/, /doc_id/, /^\s*n$/]);
	await expect(answer(page).getByRole('row').nth(1)).toHaveText(/1\s*letter-001\s*12/);
	await expect(answer(page).getByRole('row').nth(3)).toContainText('null');
	await expect(shown(page, 'Query')).toHaveText('1–3 of 3 rows');
	await footer(page, 'Query').getByRole('button', { name: 'Note' }).hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
		'Left out, since they hold media: media.',
	);
	expect(decodeURIComponent(page.url())).not.toContain('SELECT');

	await openMore(page, 'Query');
	const downloaded = page.waitForEvent('download');
	await page.getByRole('button', { name: 'Download CSV' }).click();
	expect(await readFile(await (await downloaded).path(), 'utf8')).toBe(
		'\u{FEFF}doc_id,n\r\nletter-001,12\r\nletter-002,7\r\n,1\r\n',
	);
	await page.keyboard.press('Escape');

	await rail(page).getByRole('link', { name: 'Load times', exact: true }).click();
	await expect(page.getByRole('button', { name: 'What SQL query read' })).toBeVisible();
});

test('a cut answer names its bound and is turned a page at a time; a page of rows that are other ones is refused and the one shown stays', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(409, DOOR, 'the page whose rows changed');
	await signIn(context, person('Ada'));
	await openAlone(page);
	await run(page, BIG);
	await expect(shown(page, 'Query')).toHaveText('1–100 of 10,000 rows');
	await expect(footer(page, 'Query')).toContainText('Cut: rows a query answers, 10,000');

	await button(page, 'Next page').click();
	await expect(shown(page, 'Query')).toHaveText('101–200 of 10,000 rows');
	await expect(answer(page).getByRole('row').nth(1)).toHaveText(/101\s*100/);

	await button(page, 'Next page').click();
	await expect(panel(page).getByRole('alert')).toContainText('The rows are not the same any more');
	await expect(shown(page, 'Query')).toHaveText('101–200 of 10,000 rows');
});

test('a refused query says why, shows the place in its text and selects it in the editor', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(422, DOOR, 'the query that names no column');
	await signIn(context, person('Ada'));
	await openAlone(page);
	await run(page, 'SELECT title,\n  typo\nFROM documents');

	await expect(panel(page).getByRole('alert')).toContainText('No field named typo.');
	const place = panel(page).getByRole('region', { name: 'The query around the place' });
	await expect(place.locator('mark')).toHaveText('typo');
	await expect(panel(page)).toContainText('Line 2, column 3');
	await button(page, 'Go to it').click();
	await expect(editor(page)).toBeFocused();
	expect(
		await editor(page).evaluate((el: HTMLTextAreaElement) =>
			el.value.slice(el.selectionStart, el.selectionEnd),
		),
	).toBe('typo');

	// Once the text is another, the place is no longer in it.
	await page.keyboard.type('title');
	await expect(button(page, 'Go to it')).toHaveCount(0);
});

test('a running query shows how long it has run, and Cancel ends its request; one no row answers says so', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal('ERR_ABORTED', DOOR, 'the query that is cancelled');
	await signIn(context, person('Ada'));
	await openAlone(page);
	await run(page, FOREVER);
	const elapsed = panel(page).getByTestId('query-elapsed');
	await expect(elapsed).toHaveText(/^(?!0\.0)\d+\.\d s$/);
	await expect(button(page, 'Run')).toHaveAttribute('aria-disabled', 'true');

	const ended = page.waitForEvent('requestfailed', (request) => DOOR.test(request.url()));
	await button(page, 'Cancel').click();
	await ended;
	await expect(panel(page)).toContainText(/Cancelled after \d/);
	await expect(button(page, 'Run')).toBeFocused();
	await expect(elapsed).toHaveCount(0);

	await run(page, NONE);
	await expect(panel(page)).toContainText('No row answers this query');
	await expect(shown(page, 'Query')).toHaveText('0 rows');
});

test('a described dataset’s first query is about its items, however many rows another table has', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24maps?panel=query');
	await expect(editor(page)).toHaveValue(/^SELECT doc_id, count\(\*\) AS n\nFROM chunks\n/);
});

test('names pressed in the tables’ list and examples chosen are written into the query, which the editor’s own undo takes back', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await openAlone(page);
	const tables = panel(page).getByRole('complementary', { name: 'Tables and columns' });
	await editor(page).fill('SELECT');
	await tables
		.getByRole('list', { name: 'Columns of documents' })
		.getByRole('button', { name: /^title/ })
		.click();
	await expect(editor(page)).toHaveValue('SELECT title');
	await expect(editor(page)).toBeFocused();

	await toolbar(page, 'Query').getByRole('button', { name: 'Examples' }).click();
	await page.getByRole('menuitem', { name: 'chunks joined to documents' }).click();
	await expect(editor(page)).toHaveValue(/^SELECT b\.doc_id, .+\nJOIN documents AS b/s);
	await page.keyboard.press('Control+z');
	await expect(editor(page)).toHaveValue('SELECT title');

	await toolbar(page, 'Query').getByRole('button', { name: 'Tables' }).click();
	await expect(tables).toHaveCount(0);
});

test('the query and its answer stay as the panel is popped out, where it runs as in the page, and while another dataset is read', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(`${REELS}?panel=query`);
	await run(page, 'SELECT doc_id, n FROM chunks');
	await expect(shown(page, 'Query')).toHaveText('1–3 of 3 rows');

	const popup = await popOut(page, 'Query');
	await expect(editor(popup)).toHaveValue('SELECT doc_id, n FROM chunks');
	await expect(answer(popup).getByRole('row')).toHaveCount(4);
	await run(popup, NONE);
	await expect(popup.getByText('No row answers this query')).toBeVisible();
	await popup.close();
	await expect(editor(page)).toHaveValue(NONE);

	await switchTo(page, EXPLORE);
	await page.getByRole('link', { name: /maps/i }).first().click();
	await expect(page).toHaveURL(/maps/);
	await page.goBack();
	await page.goBack();
	await expect(editor(page)).toHaveValue(NONE);
});
