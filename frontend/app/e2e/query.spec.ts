import { readFile } from 'node:fs/promises';
import type { Locator, Page } from '@playwright/test';
import { callsOf, expect, person, signIn, test } from './session';
import { footer, openMore, shown, toolbar } from './panel';
import { popOut } from './popout';
import { EXPLORE, rail, switchTo } from './rail';
import { BIG, FOREVER, NONE } from './mock-query';

// A read-only query of the open dataset, as a panel of its dock (`#lib/dock/panels/QueryPanel.svelte`): here in SQL, and in
// Cypher, whose answers are drawn, in `query-graph.spec.ts`. The stand-in viewer runs none (`mock-query.ts`); what the door
// answers and refuses is the viewer's own suite's.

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

test('the panel opens on a query made of the dataset’s own tables, which Ctrl+Enter runs; its rows are typed, counted, downloaded and listed as a read, and it is in no address @journey-query', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(REELS);
	await rail(page).getByRole('link', { name: 'Query', exact: true }).click();
	await expect(panel(page)).toBeFocused();
	await expect(editor(page)).toHaveText(/^SELECT doc_id, count\(\*\) AS n\nFROM chunks\n/, {
		useInnerText: true,
	});
	await expect(editor(page)).toHaveAccessibleDescription(
		'Read-only · at most 15 s and 10,000 rows',
	);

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
	await expect(page.getByRole('button', { name: 'What Query read' })).toBeVisible();
	await expect(shown(page, 'Load times')).toHaveText(/^\d+ loads$/);
});

test('a cut answer names its bound and is turned a page at a time by the keyboard, whose button keeps the focus; a page of rows that are other ones is refused and the one shown stays @journey-query', async ({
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

	await button(page, 'Next page').press('Enter');
	await expect(shown(page, 'Query')).toHaveText('101–200 of 10,000 rows');
	await expect(answer(page).getByRole('row').nth(1)).toHaveText(/101\s*100/);
	await expect(button(page, 'Next page')).toBeFocused();
	await button(page, 'Previous page').press('Enter');
	await expect(shown(page, 'Query')).toHaveText('1–100 of 10,000 rows');
	await expect(button(page, 'Previous page')).toBeFocused();
	await expect(button(page, 'Previous page')).toBeDisabled();

	await button(page, 'Next page').press('Enter');
	await expect(shown(page, 'Query')).toHaveText('101–200 of 10,000 rows');
	await button(page, 'Next page').press('Enter');
	await expect(panel(page).getByRole('alert')).toContainText('The rows are not the same any more');
	await expect(shown(page, 'Query')).toHaveText('101–200 of 10,000 rows');
});

test('a refused query says why while it is put right, shows the place in its text and selects it in the editor; another put in its place takes the refusal with it, and one refused under another says whose it is @journey-query', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(422, DOOR, 'the query that names no column');
	await signIn(context, person('Ada'));
	await openAlone(page);
	await editor(page).fill('');
	await page.keyboard.type('SELECT title,\n  typo\nFROM doc');
	const offered = page.getByRole('listbox', { name: 'Completions' });
	await expect(offered.getByRole('option')).toHaveText([/^documents/]);
	await page.keyboard.press('Control+Enter');

	await expect(panel(page).getByRole('alert')).toContainText('No field named typo.');
	// The list of what may be written next is not left standing over it.
	await expect(offered).toHaveCount(0);
	await expect(editor(page).getByText('typo', { exact: true })).toHaveCSS(
		'text-decoration-style',
		'wavy',
	);
	const place = panel(page).getByRole('region', { name: 'The query around the place' });
	await expect(place.locator('mark')).toHaveText('typo');
	await expect(panel(page)).toContainText('Line 2, column 3');
	await button(page, 'Go to it').click();
	await expect(editor(page)).toBeFocused();
	expect(await page.evaluate(() => getSelection()?.toString())).toBe('typo');

	// Once the text is another, the place is no longer in it.
	await page.keyboard.type('title');
	await expect(button(page, 'Go to it')).toHaveCount(0);
	await expect(panel(page).getByRole('alert')).toContainText('No field named typo.');
	const another = async (): Promise<void> => {
		await toolbar(page, 'Query').getByRole('button', { name: 'Examples' }).click();
		await page.getByRole('menuitem', { name: 'chunks joined to documents' }).click();
		await expect(editor(page)).toHaveText(/JOIN documents/);
	};
	await another();
	await expect(panel(page).getByRole('alert')).toHaveCount(0);

	const held = Promise.withResolvers<void>();
	await page.route(DOOR, async (route) => {
		await held.promise;
		await route.continue();
	});
	await run(page, 'SELECT typo\nFROM chunks');
	await another();
	held.resolve();
	await expect(panel(page).getByRole('alert')).toContainText('No field named typo.');
	await expect(panel(page)).toContainText(/No answer to\s*SELECT typo FROM chunks/);
});

test('a query larger than the viewer takes is not asked nor saved, and names the bound it is past; it is no run', async ({
	page,
	context,
}) => {
	const who = person('Ada');
	await signIn(context, who);
	await openAlone(page);
	const refused = panel(page).getByRole('alert');
	// Of too many values it is said before one is given.
	await run(page, `SELECT ${Array.from({ length: 33 }, (_, i) => `$v${i}`).join(', ')}`);
	await expect(refused).toContainText('It was not asked: the query waits for more than 32 values.');
	await editor(page).fill('SELECT n FROM chunks WHERE doc_id = $who');
	const value = panel(page).getByRole('textbox', { name: 'Value of $who' });
	await value.fill('a'.repeat(1_001));
	await value.press('Enter');
	await expect(refused).toHaveText(
		/The query is too large to run\s*It was not asked: the value of \$who is longer than 1,000 characters\./,
	);
	await button(page, 'History').click();
	await expect(page.getByText('The queries you run on this dataset are listed here')).toBeVisible();
	await page.keyboard.press('Escape');

	await button(page, 'Saved').click();
	const saved = page.getByRole('dialog', { name: 'Queries saved in this dataset’s views' });
	await saved.getByRole('textbox', { name: 'Name of the query' }).fill('Long');
	await saved.getByRole('textbox', { name: 'Name of the new view' }).fill('Mine');
	await expect(saved.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	await expect(saved).toContainText(
		'It is not saved there: the value of $who is longer than 1,000 characters.',
	);
	await page.keyboard.press('Escape');

	// One a character shorter is asked, and is the only one that was.
	await value.fill('a'.repeat(1_000));
	await value.press('Enter');
	await expect(shown(page, 'Query')).toHaveText('1–3 of 3 rows');
	const asked = (await callsOf(page, who)).filter(({ path }) => path.endsWith('/query'));
	expect(asked).toHaveLength(1);
});

test('a running query shows how long it has run, and Cancel ends its request, which is told as no failure; one no row answers says so', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal('ERR_ABORTED', DOOR, 'the query that is cancelled');
	await signIn(context, person('Ada'));
	// Beside the results and the inspector, where the panel is at its narrowest.
	await page.goto(`${REELS}?panel=results&panel=query&panel=row`);
	await run(page, FOREVER);
	const elapsed = panel(page).getByTestId('query-elapsed');
	await expect(elapsed).toHaveText(/^(?!0\.0)\d+\.\d s$/);
	const lines = (time: Element): number =>
		time.clientHeight / Number.parseFloat(getComputedStyle(time).lineHeight);
	expect(await elapsed.evaluate(lines)).toBe(1);
	await expect(button(page, 'Run')).toHaveAttribute('aria-disabled', 'true');

	const ended = page.waitForEvent('requestfailed', (request) => DOOR.test(request.url()));
	await button(page, 'Cancel').click();
	await ended;
	await expect(
		panel(page)
			.getByRole('status')
			.getByText(/^Cancelled after \d/),
	).toBeAttached();
	await expect(button(page, 'Run')).toBeFocused();
	await expect(elapsed).toHaveCount(0);

	await run(page, NONE);
	await expect(panel(page)).toContainText('No row answers this query');
	await expect(shown(page, 'Query')).toHaveText('0 rows');

	await rail(page).getByRole('link', { name: 'Load times', exact: true }).click();
	const loads = page.getByRole('table', { name: 'What this page loaded' });
	const plain = await loads
		.getByText('From the tables’ metadata, no row read')
		.first()
		.evaluate((words) => getComputedStyle(words).color);
	await expect(loads.getByText('Cancelled', { exact: true })).toHaveCSS('color', plain);
});

test('what was run is listed after a reload with how it ended, and is run again with its values, until it is cleared, which Undo takes back', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await openAlone(page);
	await run(page, NONE);
	await expect(shown(page, 'Query')).toHaveText('0 rows');
	// One line written over another at once, as dictation does it, leaves no word's colour on the line, which the browser
	// writes there about every second time.
	const ink = (el: Element): string => getComputedStyle(el).color;
	const inks = new Set<string>();
	for (const table of ['chunks', 'documents', 'chunks', 'documents', 'chunks', 'documents']) {
		await editor(page).press('End');
		await editor(page).fill(`SELECT doc_id FROM ${table}`);
		inks.add(await editor(page).locator('.cm-line').evaluate(ink));
	}
	expect([...inks]).toEqual([await editor(page).evaluate(ink)]);
	const written = 'SELECT doc_id, n FROM chunks WHERE n > $most';
	await editor(page).fill(written);
	await panel(page).getByRole('textbox', { name: 'Value of $most' }).fill('2');
	await page.keyboard.press('Enter');
	await expect(shown(page, 'Query')).toHaveText('1–3 of 3 rows');

	await page.reload();
	await expect(editor(page)).toHaveText(/^SELECT doc_id, count/);
	const past = page.getByRole('list', { name: 'Past queries' });
	await button(page, 'History').click();
	await expect(past.getByRole('listitem')).toHaveText([
		/n > \$most\s*\$most = 2\s*3 rows · /,
		/WHERE false\s*0 rows · /,
	]);
	const asked = page.waitForRequest(DOOR);
	await past.getByRole('button', { name: `Run again: ${written}` }).click();
	expect((await asked).postDataJSON()).toMatchObject({
		text: written,
		parameters: { most: { value: '2' } },
	});
	await expect(editor(page)).toHaveText(written);
	await expect(shown(page, 'Query')).toHaveText('1–3 of 3 rows');

	await button(page, 'History').click();
	const both = await past.getByRole('listitem').allTextContents();
	await page.getByRole('button', { name: 'Clear', exact: true }).press('Enter');
	await expect(page.getByRole('status').filter({ hasText: 'The list was cleared.' })).toBeVisible();
	await expect(past).toHaveCount(0);
	const undo = page.getByRole('button', { name: 'Undo', exact: true });
	await expect(undo).toBeFocused();
	await undo.press('Enter');
	await expect(past.getByRole('listitem')).toHaveText(both);
	await page.getByRole('button', { name: 'Clear', exact: true }).press('Enter');
	await expect(past).toHaveCount(0);
	// Once it was closed, it is no longer taken back.
	await page.keyboard.press('Escape');
	await expect(undo).toHaveCount(0);
	await button(page, 'History').click();
	const none = page.getByText('The queries you run on this dataset are listed here');
	await expect(none).toBeVisible();
	await expect(undo).toHaveCount(0);
	await page.reload();
	await button(page, 'History').click();
	await expect(none).toBeVisible();
});

test('an editor whose file is gone from the server, as after a release, says so and offers to load the page again; the query it opened on runs all the same', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(404, /\/_app\/immutable\//, 'the editor’s file, gone with its release');
	await signIn(context, person('Ada'));
	await page.goto(`${REELS}?panel=results`);
	await expect(shown(page, 'Results')).toBeVisible();
	let released = true;
	await page.route('**/_app/immutable/**', (route) =>
		released ? route.fulfill({ status: 404, body: '' }) : route.continue(),
	);

	await rail(page).getByRole('link', { name: 'Query', exact: true }).click();
	await expect(panel(page).getByRole('alert')).toContainText('The editor could not be loaded');
	await expect(panel(page)).toContainText('FROM chunks');
	await button(page, 'Run').click();
	await expect(answer(page).getByRole('row')).toHaveCount(4);

	released = false;
	await button(page, 'Reload the page').click();
	await expect(editor(page)).toHaveText(/^SELECT doc_id/);
	await expect(panel(page).getByRole('alert')).toHaveCount(0);
});

test('a described dataset’s first query is about its items, however many rows another table has', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24maps?panel=query');
	await expect(editor(page)).toHaveText(/^SELECT doc_id, count\(\*\) AS n\nFROM chunks\n/, {
		useInnerText: true,
	});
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
	await expect(editor(page)).toHaveText('SELECT title');
	await expect(editor(page)).toBeFocused();

	await toolbar(page, 'Query').getByRole('button', { name: 'Examples' }).click();
	await page.getByRole('menuitem', { name: 'chunks joined to documents' }).click();
	await expect(editor(page)).toHaveText(/^SELECT b\.doc_id, .+\nJOIN documents AS b/s, {
		useInnerText: true,
	});
	await page.keyboard.press('Control+z');
	await expect(editor(page)).toHaveText('SELECT title');

	await toolbar(page, 'Query').getByRole('button', { name: 'Tables' }).click();
	await expect(tables).toHaveCount(0);
});

test('the query and its answer stay as the panel is popped out, where it runs as in the page; while another dataset is read the query stays, and is run again for its answer', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(`${REELS}?panel=query`);
	await run(page, 'SELECT doc_id, n FROM chunks');
	await expect(shown(page, 'Query')).toHaveText('1–3 of 3 rows');

	const popup = await popOut(page, 'Query');
	await expect(editor(popup)).toHaveText('SELECT doc_id, n FROM chunks');
	await expect(answer(popup).getByRole('row')).toHaveCount(4);
	await run(popup, NONE);
	await expect(popup.getByText('No row answers this query')).toBeVisible();
	await popup.close();
	await expect(editor(page)).toHaveText(NONE);

	await switchTo(page, EXPLORE);
	await page.getByRole('link', { name: /maps/i }).first().click();
	await expect(page).toHaveURL(/maps/);
	await page.goBack();
	await page.goBack();
	await expect(editor(page)).toHaveText(NONE);
	await expect(panel(page)).toContainText('What the query above answers is shown here.');
});
