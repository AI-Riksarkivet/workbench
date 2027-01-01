import { readFile } from 'node:fs/promises';
import type { Locator, Page } from '@playwright/test';
import { expect, test, callsOf, person, signIn, wait } from './session';
import { storeReading } from './readings';
import { EDGE } from './ports';
import { dockGroups, footer, openMore, shown, toolbar } from './panel';
import { popOut } from './popout';
import { versionAt } from './table-at';

// A dataset with no workbench descriptor, in a source that is not a lakehouse: listed under its source as a
// plain table with what could not be opened, and shown in the dock as rows and one row, from its schema. What
// the table cannot do stays on screen, disabled, with the reason (`#lib/explore/pane-capabilities.ts`).

test('the dataset list groups the datasets by source and says what could not be read', async ({
	page,
	context,
}) => {
	const who = person('Edsger');
	await signIn(context, who);
	await page.goto('/datasets');

	const archive = page.getByRole('region', { name: 'Field archive' });
	await expect(archive).toContainText('Lance namespace');
	await expect(archive).toContainText('read-only');
	const survey = archive.getByRole('link', { name: /^Survey\b/ });
	await expect(survey).toContainText('Table');
	await expect(survey).toContainText('drafts could not be opened: the catalog lists it');
	await expect(archive.getByRole('list', { name: 'Not listed' })).toContainText(
		'sealed could not be read: catalog denied the request',
	);
	const lake = page.getByRole('list', { name: 'Datasets in The lakehouse' });
	await expect(lake.getByRole('link')).toHaveCount(9);
	// Datasets the catalog lists and nobody can open say why, from the listing (silver, opened within the
	// minute) or the list's own read (gold, locked): no request fails, which the suite's console guard holds.
	const why = (name: RegExp, tables: string, reason: string) =>
		expect(lake.getByRole('link', { name })).toContainText(
			new RegExp(`${tables} · could not be opened: .*${reason}`),
		);
	await why(/^Gold\b/, '1 table', 'the catalog lists it, but holds no version of it to read');
	await why(/^Silver\b/, '2 tables', 'the catalog lists it, but holds no version of it to read');
	await why(
		/^Locked/,
		'1 table',
		'the catalog lists its tables, but does not let you read the rows',
	);
	// What the listing already answered is not asked again; what it did not is asked at the list's own door.
	const summaries = (await callsOf(page, who))
		.filter((c) => c.path.endsWith('/summary'))
		.map((c) => c.path);
	expect(summaries).not.toContain('/api/datasets/lake~acme%24silver/summary');
	expect(summaries).toContain('/api/datasets/lake~acme%24gold/summary');

	// Hovering a card preloads its page, except one known not to open, whose page's read is refused.
	await lake.getByRole('link', { name: /^Locked\b/ }).hover();
	const preloaded = page.waitForRequest((req) =>
		req.url().endsWith('/api/datasets/lake~acme%24letters'),
	);
	await lake.getByRole('link', { name: /^Letters\b/ }).hover();
	await preloaded;
	const pages = (await callsOf(page, who)).map((c) => c.path);
	expect(pages).not.toContain('/api/datasets/lake~acme%24locked');
});

test('a plain table pages, sorts, searches and ranks its rows, and opens one in full @journey-table', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	await page.goto('/datasets/archive~field%24survey');

	const rows = page.getByRole('region', { name: 'Rows' });
	const table = rows.getByRole('table');
	await expect(table.getByRole('row')).toHaveCount(5);
	await expect(shown(page, 'Rows')).toHaveText('1–4 of 4 rows');
	// One page: no arrows to turn it.
	await expect(rows.getByRole('navigation', { name: 'Row pages' })).toHaveCount(0);

	await rows.getByRole('button', { name: 'n', exact: true }).click();
	await rows.getByRole('button', { name: 'n', exact: true }).click();
	await expect(table.getByRole('row').nth(1)).toContainText('salt and grain');
	await expect(table.getByRole('columnheader', { name: /^n integer$/ })).toHaveAttribute(
		'aria-sort',
		'descending',
	);

	await rows.getByRole('searchbox').fill('salt');
	await rows.getByRole('searchbox').press('Enter');
	await expect(table.getByRole('row')).toHaveCount(3);

	// While the row is being read, what it cannot do yet says that, and nothing of a table not read yet.
	const { promise: held, resolve: answer } = Promise.withResolvers<void>();
	const aRow = /\/tables\/observations\/rows\/0\?/;
	await page.route(aRow, async (route) => {
		await held;
		await route.fallback();
	});
	await table.getByRole('row', { name: /salt in the harbour/ }).click();
	const row = page.getByRole('region', { name: 'Values', exact: true });
	const similar = row.getByRole('button', { name: 'Similar rows' });
	await expect(similar).toHaveAccessibleDescription('The row is still being read.');
	answer();
	await expect(row).toContainText('salt in the harbour');
	await expect(shown(page, 'Values')).toHaveText('observations, row id 0');
	await similar.click();
	await expect(shown(page, 'Rows')).toHaveText('1–3 of 3 nearest rows');

	const calls = (await callsOf(page, who)).filter((c) => c.path.includes('/rows'));
	const at = `version=${encodeURIComponent(versionAt(3))}`;
	expect(calls.map((c) => new URLSearchParams(c.query ?? '').toString())).toEqual(
		expect.arrayContaining([
			`offset=0&limit=50&sort=n&order=desc&${at}`,
			`offset=0&limit=50&q=salt&${at}`,
			`offset=0&limit=50&near=0&${at}`,
		]),
	);
});

test('a plain table’s rows are narrowed by a column, by a cell and from the address, and a filter it cannot use is said by name', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(422, /\/rows\?/, 'the last link asks a number column for a word');
	const who = person('Grace');
	await signIn(context, who);
	await page.goto('/datasets/archive~field%24survey');
	const table = page.getByRole('region', { name: 'Rows' }).getByRole('table');
	const chips = toolbar(page, 'Rows').getByRole('button', { name: /^Remove the filter/ });
	await expect(table.getByRole('row')).toHaveCount(5);

	await toolbar(page, 'Rows').getByRole('button', { name: 'Filters' }).click();
	const form = page.getByRole('form', { name: 'Filter by a column' });
	await form.getByRole('combobox', { name: /^Column/ }).click();
	await page.getByRole('option', { name: /^note/ }).click();
	// Of a column of few values the form asks which of them.
	const condition = form.getByLabel('Condition');
	await expect(condition).toHaveText('is');
	await condition.click();
	await page.getByRole('option', { name: 'contains' }).click();
	await form.getByLabel('Value', { exact: true }).fill('salt');
	await form.getByRole('button', { name: 'Add filter' }).click();
	await expect(shown(page, 'Rows')).toHaveText('1–2 of 2 matching rows');

	await table.getByRole('cell', { name: 'Lübeck' }).click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Not this value' }).click();
	await expect(shown(page, 'Rows')).toHaveText('1–1 of 1 matching rows');
	await expect(table.getByRole('row').nth(1)).toContainText('salt in the harbour');
	expect(new URL(page.url()).searchParams.getAll('where')).toEqual([
		'note.contains.salt',
		'dst.ne.Lübeck',
	]);

	await page.reload();
	await expect(shown(page, 'Rows')).toHaveText('1–1 of 1 matching rows');
	await expect(chips).toHaveCount(2);
	await chips.first().click();
	await expect(shown(page, 'Rows')).toHaveText('1–3 of 3 matching rows');
	const asked = (await callsOf(page, who)).findLast((c) => c.path.endsWith('/rows'));
	expect(new URLSearchParams(asked?.query ?? '').getAll('filter')).toEqual([
		'{"column":"dst","op":"ne","value":"Lübeck"}',
	]);

	await page.goto('/datasets/archive~field%24survey?where=depth.gt.3');
	const rows = page.getByRole('region', { name: 'Rows' });
	await expect(rows).toContainText('depth is a column this table no longer has');
	await expect(shown(page, 'Rows')).toHaveText('1–4 of 4 rows');

	await page.goto('/datasets/archive~field%24survey?where=n.eq.many&where=n.gt.few');
	await expect(
		page.getByText(
			"Filters were left out: n holds whole numbers, and 'many' is not one; n holds whole numbers, and 'few' is not one.",
		),
	).toBeVisible();
	await expect(chips).toHaveCount(0);
	await expect(shown(page, 'Rows')).toHaveText('1–4 of 4 rows');
});

test('a sort that is refused leaves the columns in reach, whose menus sort another way or say why one cannot', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(400, /\/rows\?/, 'the spec refuses the sort by n as past a bound');
	await signIn(context, person('Grace'));
	consoleGuard.allowRefusal(503, /\/rows\?/, 'the spec fails the first read of the sorted rows');
	const why =
		"sorting by 'n' reads its whole column, 1.2 GiB on disk, past the 1 GiB a sort may read; search or page it unsorted instead";
	// The viewer is away for the first ask, which is no fault of the sort, and refuses the sort itself after it.
	let away = true;
	await page.route(/\/rows\?.*sort=n&/, (route) =>
		route.fulfill({
			status: away ? 503 : 400,
			contentType: 'application/problem+json',
			body: away
				? problemBody(503, 'Service Unavailable', 'serviceunavailableerror', 'the store is away')
				: problemBody(400, 'Bad Request', 'validationerror', why),
		}),
	);
	await page.goto('/datasets/archive~field%24survey');
	const rows = page.getByRole('region', { name: 'Rows' });
	const optionsOf = (column: string) =>
		rows
			.getByRole('columnheader', { name: new RegExp(`^${column} `) })
			.getByRole('button', { name: 'options' });
	await rows.getByRole('button', { name: 'n', exact: true }).click();
	await expect(rows.getByRole('alert')).toContainText(
		'The rows could not be read: the store is away',
	);
	// A read that ran out of time answers so too: the heads stay, so another sort is in reach.
	await optionsOf('note').click();
	await page.getByRole('menuitem', { name: 'Sort descending' }).click();
	await expect(rows.getByRole('columnheader', { name: /^note / })).toHaveAttribute(
		'aria-sort',
		'descending',
	);
	await rows.getByRole('button', { name: 'n', exact: true }).click();
	await expect(rows.getByRole('alert')).toBeVisible();
	away = false;
	await rows.getByRole('button', { name: 'Try again' }).click();
	await expect(rows.getByText('Could not sort by n', { exact: true })).toBeVisible();
	await expect(rows.getByRole('alert')).toHaveText(why);

	await optionsOf('note').click();
	await page.getByRole('menuitem', { name: 'Sort ascending' }).click();
	await expect(rows.getByRole('columnheader', { name: /^note / })).toHaveAttribute(
		'aria-sort',
		'ascending',
	);
	await rows.getByRole('button', { name: 'n', exact: true }).click();
	await rows.getByRole('button', { name: 'Clear the sort' }).click();
	await expect(shown(page, 'Rows')).toHaveText('1–4 of 4 rows');

	// A column nothing sorts by says why where the keyboard comes: its menu's own description.
	await optionsOf('image').press('Enter');
	await expect(page.getByRole('menu', { name: 'Column image' })).toHaveAccessibleDescription(
		'image holds files, which cannot be sorted.',
	);
});

test('the rows listed download as a CSV file from a popped-out Rows, and nothing is asked for them', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	await page.goto('/datasets/archive~field%24survey?where=note.contains.salt');
	await expect(shown(page, 'Rows')).toHaveText('1–2 of 2 matching rows');
	const popout = await popOut(page, 'Rows');
	await expect(shown(popout, 'Rows')).toHaveText('1–2 of 2 matching rows');
	await openMore(popout, 'Rows');
	const before = (await callsOf(page, who)).length;
	const [file] = await Promise.all([
		popout.waitForEvent('download'),
		popout.getByRole('button', { name: 'Download CSV' }).click(),
	]);

	expect(file.suggestedFilename()).toBe('archive-field-survey-observations-v3-rows-1-2.csv');
	expect(await readFile(await file.path(), 'utf8')).toBe(
		'\u{FEFF}n,note,tags,embedding,image,site,src,dst,place\r\n' +
			'3,salt in the harbour,"[""coast""]",not read,1.0 KiB,Visby,Visby,Kalmar,Sverige/Gotland/Visby\r\n' +
			'4,salt and grain,"[""coast"",""trade""]",not read,linked file,Visby,Visby,Lübeck,Sverige/Gotland/Visby\r\n',
	);
	expect((await callsOf(page, who)).length).toBe(before);
});

test('a plain table opens on its rows beside its schema; a row opened from the keyboard opens Row at the right, the reader left on the row where they were', async ({
	page,
	context,
}) => {
	// Short enough that the rows scroll.
	await page.setViewportSize({ width: 1280, height: 320 });
	await signIn(context, person('Grace'));
	await page.goto('/datasets/archive~field%24survey');
	const table = page.getByRole('region', { name: 'Rows' }).getByRole('table');
	await expect(table.getByRole('row')).toHaveCount(5);
	expect(await dockGroups(page)).toEqual([['Rows'], ['Schema']]);

	const last = table.getByRole('row').last();
	await last.focus();
	const scrolled = () => table.evaluate((el) => el.parentElement!.scrollTop);
	await expect.poll(scrolled).toBeGreaterThan(0);
	await page.keyboard.press('Enter');
	await expect.poll(() => dockGroups(page)).toEqual([['Rows'], ['Schema'], ['Values']]);
	const row = page.getByRole('region', { name: 'Values', exact: true });
	await expect(row.getByRole('term').first()).toHaveText(/^\s*n\s*whole number\s*$/);
	await expect(row.getByRole('button', { name: 'Copy note', exact: true })).toBeAttached();
	await expect(last).toBeFocused();
	await expect(last).toBeInViewport();
	await expect.poll(scrolled).toBeGreaterThan(0);
});

test('a row’s blob cell is previewed through a signed link: a picture drawn, a recording playable', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/archive~field%24survey');
	const table = page.getByRole('region', { name: 'Rows' }).getByRole('table');
	const row = page.getByRole('region', { name: 'Values', exact: true });
	// A file its table only links to says its size once its link does, and is drawn as any other small picture.
	const linked = table.getByRole('row', { name: /salt and grain/ });
	await expect(linked).toContainText('2.0 KiB');
	await expect
		.poll(() => linked.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
		.toBe(8);

	await table.getByRole('row', { name: /salt in the harbour/ }).click();
	const picture = row.getByRole('img', { name: 'image of row 0' });
	await expect(picture).toHaveAttribute('src', /\/api\/signed-media\//);
	await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(8);
	await expect(row.getByText('image/png', { exact: true })).toBeVisible();

	await table.getByRole('row', { name: /letters from the governor/ }).click();
	const sound = row.locator('audio');
	await expect(sound).toHaveAttribute('src', /\/api\/signed-media\//);
	await expect
		.poll(() => sound.evaluate((el: HTMLAudioElement) => el.readyState))
		.toBeGreaterThanOrEqual(1);
	await expect(row.getByRole('img', { name: /of row/ })).toHaveCount(0);
});

test('the page’s store holds one copy of a page of a table’s rows, and a revalidated read of it decodes nothing again', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	// The page's clock is the spec's to move past a read's freshness, rather than waiting it out.
	await page.clock.install();
	await page.goto('/datasets/archive~field%24survey?perf=1');
	const rows = page.getByRole('region', { name: 'Rows' });
	await expect(rows.getByRole('table').getByRole('row')).toHaveCount(5);
	await rows
		.getByRole('table')
		.getByRole('row', { name: /salt in the harbour/ })
		.click();
	await expect(page.getByRole('region', { name: 'Values', exact: true })).toContainText(
		'salt in the harbour',
	);
	// The page of rows and the row opened from it: an entry each, both held.
	const held = await storeReading(page);
	expect(held.kinds['table-rows']).toBe(1);
	expect(held.kinds['table-row']).toBe(1);
	expect(held.held).toBe(held.entries);

	// The page asked again a second later (past a read's freshness, `FRESH_MS`), after a search in between: the browser
	// revalidates it by its ETag, the viewer answers 304, and the store keeps the one entry it holds for that version,
	// decoding only the search's page.
	await page.clock.fastForward(1_100);
	await rows.getByRole('searchbox').fill('salt');
	await rows.getByRole('searchbox').press('Enter');
	await expect(rows.getByRole('table').getByRole('row')).toHaveCount(3);
	await page.clock.fastForward(1_100);
	const reread = page.waitForEvent('requestfinished', (req) => {
		const url = new URL(req.url());
		return url.pathname.endsWith('/rows') && !url.searchParams.has('q');
	});
	await rows.getByRole('searchbox').fill('');
	await rows.getByRole('searchbox').press('Enter');
	await expect(rows.getByRole('table').getByRole('row')).toHaveCount(5);
	// The page shows the answer it holds at once; the reading is taken once the read's answer is in and handled.
	await reread;
	await page.evaluate(
		() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))),
	);
	await expect
		.poll(async () =>
			(await callsOf(page, who))
				.filter((c) => c.path.endsWith('/rows') && !(c.query ?? '').includes('q='))
				.map((c) => c.status),
		)
		.toEqual([200, 304]);
	const again = await storeReading(page);
	expect(again.kinds['table-rows']).toBe(2);
	expect(again.decodes).toBe(held.decodes + 1);
});

test('what a plain table cannot do is disabled with its reason', async ({ page, context }) => {
	await signIn(context, person('Barbara'));
	await page.goto('/datasets/archive~field%24survey');

	// The dock opens the rows and the schema; every view its columns could feed is offered to set up.
	await expect(page.getByRole('tab')).toHaveCount(2);
	await page.getByRole('button', { name: 'Open a panel' }).first().click();
	const views = page.getByRole('menu').getByRole('group', { name: 'All rows' });
	for (const view of ['Atlas', 'Graph', 'Tree'])
		await expect(views.getByRole('menuitem', { name: view })).toContainText('Set up…');
	await expect(page.getByRole('menuitem', { name: 'Player' })).toHaveAccessibleDescription(
		'nothing describes this table’s media to a player, and Values shows a row’s own pictures and sound',
	);
	await page.keyboard.press('Escape');
	await expect(page.getByRole('menu')).toHaveCount(0);
	await page.getByRole('table').getByRole('row').nth(1).click();
	const send = footer(page, 'Values').getByRole('button', { name: 'Send to a project' });
	await expect(send).toHaveAccessibleDescription(
		'Archive can be read here but not labeled: whoever runs the workbench may allow labeling it',
	);
	await send.focus();
	await expect(page.getByRole('status').filter({ hasText: /^Send to a project — / })).toHaveText(
		'Send to a project — Archive can be read here but not labeled: whoever runs the workbench may allow labeling it',
	);
	await send.blur();
	await expect(page.getByRole('status').filter({ hasText: /^Send to a project — / })).toBeHidden();
	await send.hover();
	await expect(page.getByRole('status').filter({ hasText: /^Send to a project — / })).toBeVisible();
});

// ── describing a plain dataset (`#lib/describe`, the annotator's `/descriptors` doors) ──────────────────────────────
// The films (`mock-descriptors.ts`) are a plain dataset of three tables whose suggestion holds every state: what Lance
// states, what one candidate fits, what a person is asked, and what nothing fits.

const FILMS = '/datasets/lake~acme%24films';

/** The status bar at the foot of the page. */
const statusBar = (page: Page): Locator => page.getByRole('region', { name: 'Status' });
/** How many tables it says the page reads, and when they were last written, which opens the list of them. */
const tablesRead = (page: Page): Locator =>
	statusBar(page).getByRole('button', { name: /^Tables and versions: / });
/** What the foot of the Schema panel, which a plain dataset opens beside its rows, says of who described it. */
const described = (page: Page): Locator => page.getByTestId('schema-description');
/** What it says first where nothing does, and the status bar where that panel is closed. */
const UNDESCRIBED = 'This dataset is not described yet';
const UNUSED = 'This dataset’s description could not be used';

/** Open what the status bar says of the dataset's description, and answer the detail it opens. */
async function description(page: Page): Promise<Locator> {
	await statusBar(page)
		.getByRole('button', { name: /^Description: / })
		.click();
	return page.getByRole('dialog', { name: 'Description' });
}

/** The dock's menu, which opens the panels. */
async function datasetMenu(page: Page): Promise<Locator> {
	await page.getByRole('button', { name: 'Open a panel' }).first().click();
	return page.getByRole('menu');
}

/** The description being edited, beside the tables in the Schema panel. */
const editor = (page: Page): Locator =>
	page.getByRole('region', { name: 'Edit the description', exact: true });
const role = (within: Locator, path: string): Locator => within.locator(`[data-role="${path}"]`);
/** Open a role of the description being edited, and answer its choices. */
async function openRole(within: Locator, path: string): Promise<Locator> {
	const row = role(within, path);
	const head = row.locator('button[aria-expanded]');
	if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
	return row.getByRole('group').first();
}

/** Start describing from the foot of the Schema panel. */
async function describeFrom(page: Page): Promise<Locator> {
	await footer(page, 'Schema').getByRole('button', { name: 'Describe', exact: true }).click();
	await expect(role(editor(page), 'search')).toBeVisible();
	return editor(page);
}

/** Answer what the films ask: the chunks are the items, keyed by document and chunk, a document is called by its
 *  `namn`, and the score column is a model's confidence, named with its model. */
async function answerFilms(pane: Locator): Promise<void> {
	await (await openRole(pane, 'document.title')).getByRole('checkbox', { name: 'namn' }).click();
	await (await openRole(pane, 'search')).getByText('chunks', { exact: true }).click();
	const key = await openRole(pane, 'search.key_fields');
	await key.getByRole('checkbox', { name: 'doc_id' }).click();
	await key.getByRole('checkbox', { name: 'chunk_id' }).click();
	await (await openRole(pane, 'scores')).getByText('chunks.score', { exact: true }).click();
	await (await openRole(pane, 'scores.model')).getByRole('textbox').fill('scorer-2');
}

test('a candidate naming a table the reader may not write is shown unavailable, and the save leaves it out', async ({
	page,
	context,
}) => {
	await signIn(context, person('Partial'));
	await page.goto(FILMS);
	const dialog = await describeFrom(page);

	const refusedTo = 'Not available to you';
	await expect(
		(await openRole(dialog, 'search')).getByRole('list', { name: refusedTo }).getByRole('listitem'),
	).toHaveText('chunk_frames You may not write chunk_frames, which it would name.');
	await expect(
		(await openRole(dialog, 'frames')).getByRole('list', { name: refusedTo }).getByRole('listitem'),
	).toHaveText('chunk_frames.frame_blob You may not write chunk_frames, which it would name.');
	await answerFilms(dialog);
	await dialog.getByRole('button', { name: 'Save description' }).click();

	await expect(dialog).toBeHidden();
	await expect(described(page)).toHaveText(/^\s*Described by Partial, \d/);
});

test('a writer states a dataset’s graph, its node types and what relates them, and the schema draws it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Olga'));
	await page.goto(FILMS);
	const dialog = await describeFrom(page);
	await answerFilms(dialog);
	const save = dialog.getByRole('button', { name: 'Save description' });
	await expect(save).toBeEnabled();

	const graph = await openRole(dialog, 'graph');
	/** Pick `option` in the select called `name`. */
	const pick = async (name: string, option: string): Promise<void> => {
		await graph.getByRole('combobox', { name: new RegExp(`^${name}`) }).click();
		await page.getByRole('option', { name: option, exact: true }).click();
	};
	await graph.getByRole('button', { name: 'State a graph' }).click();
	const called = graph.getByRole('textbox', { name: 'What the node type is called' });
	await pick('Table of', 'documents');
	await called.fill('Film');
	await expect(graph.getByRole('combobox', { name: /^Key of Film/ })).toContainText('doc_id');
	await graph.getByRole('button', { name: 'Add a relationship' }).click();
	// What of it is still to be said is named at the foot, and the save waits for it.
	await expect(save).toBeDisabled();
	await expect(dialog).toContainText('RELATES_TO: the column naming its Film');
	await graph.getByRole('textbox', { name: 'What the relationship is called' }).fill('SHOWS');
	await pick('Table of SHOWS', 'chunks');
	await graph.getByRole('combobox', { name: /^From key of SHOWS/ }).click();
	// An end is a column of the key's own type: a chunk's number names no film.
	await expect(page.getByRole('option', { name: 'chunk_id' })).toHaveCount(0);
	await page.getByRole('option', { name: 'doc_id', exact: true }).click();
	await pick('To key of SHOWS', 'namn');

	// A second one, said to be passages before its table is chosen, stays so over the table.
	await graph.getByRole('button', { name: 'Add a node type' }).click();
	const passages = graph.getByRole('checkbox', { name: /^Passages the others are found in/ });
	await passages.click();
	await pick('Table of', 'chunks');
	await expect(passages).toBeChecked();
	await pick('Key of', 'chunk_id');
	await pick('Document of', 'doc_id');
	await pick('Text of', 'text');
	// Its name, typed through the first one's, takes nothing of it, and what it is called meanwhile is said.
	await called.fill('Film');
	await expect(graph).toContainText('Another node type is called Film: this one is still called');
	await expect(called).toHaveAttribute('aria-invalid', 'true');
	await called.fill('Line');
	await expect(graph).not.toContainText('Another node type is called');

	const sent = page.waitForRequest((request) => request.method() === 'PUT');
	await save.click();
	const { answers } = (await sent).postDataJSON() as { answers: { graph: unknown } };
	expect(answers.graph).toMatchObject({
		nodes: [
			{ label: 'Film', table: 'documents', key: 'doc_id', passage: null },
			{
				label: 'Line',
				table: 'chunks',
				key: 'chunk_id',
				passage: { document: 'doc_id', text: 'text' },
			},
		],
		relationships: [
			{ type: 'SHOWS', source: 'Film', target: 'Film', source_key: 'doc_id', target_key: 'namn' },
		],
	});
	await expect(dialog).toBeHidden();
	await expect(page.getByRole('article', { name: 'documents', exact: true })).toContainText('Film');

	// Read again, the graph is among the roles with what it states, though nothing in the tables suggested one.
	await expect(
		role(page.getByRole('region', { name: 'Description', exact: true }), 'graph'),
	).toHaveText(/^\s*Knowledge graph\s*Film, Line; SHOWS\s*$/);
});

test('a description naming a table that no longer exists is offered to be described again or cleared', async ({
	page,
	context,
}) => {
	await signIn(context, person('Heir'));
	await page.goto(FILMS);

	// The Schema panel says it plainly, and offers to describe it again where the reader may; the bar does where that
	// panel is not shown.
	await expect(shown(page, 'Schema')).toContainText(UNUSED);
	await footer(page, 'Schema').getByRole('button', { name: 'Describe again' }).click();
	// What it said of that table is out, and said so; the rest stands, and could be saved as it is.
	await expect(role(editor(page), 'frames')).toContainText('stills.frame_blob does not fit');
	await expect(role(editor(page), 'search.key_fields')).toContainText('doc_id, chunk_id');
	await expect(editor(page).getByRole('button', { name: 'Save description' })).toBeEnabled();
	await editor(page).getByRole('button', { name: 'Cancel' }).click();
	await page.getByRole('button', { name: 'Close Schema' }).click();
	await expect(statusBar(page)).toContainText(UNUSED);
	await expect(statusBar(page).getByRole('button', { name: 'Describe again' })).toBeVisible();
	const bar = await description(page);
	await expect(bar).toContainText(
		'The description Ada set names a table that is not there, so it applies to nobody',
	);
	await bar.getByRole('button', { name: 'Show in Schema' }).click();
	const pane = page.getByRole('region', { name: 'Description', exact: true });
	await expect(pane).toContainText('The one Ada set names a table that is not there');
	await pane.getByRole('button', { name: 'Clear', exact: true }).click();
	const asked = page.getByRole('alertdialog', { name: 'Clear the description?' });
	// The careful answer has the focus.
	await expect(asked.getByRole('button', { name: 'Cancel' })).toBeFocused();
	await asked.getByRole('button', { name: 'Clear', exact: true }).click();

	await expect(shown(page, 'Schema')).toContainText(UNDESCRIBED);
	await expect(
		footer(page, 'Schema').getByRole('button', { name: 'Describe', exact: true }),
	).toBeVisible();
	await expect(pane).toContainText('Nothing describes this dataset');

	// A stamp that gives a role to a column its views cannot read is not used either: the reader is told the role, the
	// column, what it holds and what it must be, as the viewer said it.
	const why =
		'its descriptor does not fit its tables: time: chunks.namn, the start, is string, not a whole number, a float or a double';
	await page.route(
		/\/api\/viewer\/api\/datasets\/lake~acme%24films(\/schema)?(\?|$)/,
		async (route) => {
			const answer = await route.fetch();
			const body = (await answer.json()) as { problem?: string; description?: { problem: string } };
			if (body.description) body.description.problem = why;
			else body.problem = why;
			await route.fulfill({ response: answer, json: body });
		},
	);
	await page.reload();
	await expect(shown(page, 'Schema')).toContainText(UNUSED);
	await toolbar(page, 'Schema').getByRole('button', { name: 'Description', exact: true }).click();
	await expect(pane).toContainText(`It could not be used: ${why}.`);
});

test('a dataset described on its page goes on reading the versions its page opened at', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/search\/api\/search/,
		'the stand-in search holds no films: what the test reads is the versions the search names',
	);
	const who = person('Olga');
	await signIn(context, who);
	await page.goto(FILMS);
	const dialog = await describeFrom(page);
	await answerFilms(dialog);
	await dialog.getByRole('button', { name: 'Save description' }).click();
	await expect(dialog).toBeHidden();
	await expect(described(page)).toHaveText(/^\s*Described by Olga, \d/);
	await write(page, who, 'lake~acme$films', 'chunks', 9);

	// The page mounted again on its description names the versions it opened at, not the one written since.
	const asked = page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/api/search'));
	await page.getByRole('searchbox', { name: /this dataset/ }).fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	const at = new URL((await asked).url()).searchParams.getAll('at');
	expect(at.length).toBeGreaterThan(0);
	expect(at).not.toContain(`chunks@${versionAt(9)}`);
});

/** A problem body as the annotator's door answers it (`workbench.exceptions._problem`). */
const problemBody = (status: number, title: string, type: string, detail: string, extra = {}) =>
	JSON.stringify({ type: `about:blank#${type}`, title, status, detail, ...extra });

test('a writer describes a plain dataset by answering what is asked, and it is explored as media @journey-describe', async ({
	page,
	context,
}) => {
	const who = person('Olga');
	await signIn(context, who);
	await page.goto(FILMS);

	await expect(shown(page, 'Schema')).toContainText(UNDESCRIBED);
	// Undescribed, its rows have no identity a task can name: the Rows panel's Send says so.
	const send = footer(page, 'Rows').getByRole('button', { name: 'Send to a project' });
	await expect(send).toHaveAttribute('aria-disabled', 'true');
	await expect(send).toHaveAccessibleDescription(
		'Describe this dataset first: its rows have no identity yet.',
	);
	const dialog = await describeFrom(page);
	const save = dialog.getByRole('button', { name: 'Save description' });
	await expect(save).toBeDisabled();
	// A title is required where a column could be one, as the door refuses a description naming none.
	await expect(save).toHaveAccessibleDescription(
		/^2 answers left before it can be saved\s*Table of items\s*A title \(namn could be one\)$/,
	);
	// What is left leads to where it is answered.
	await dialog.getByRole('button', { name: 'A title (namn could be one)' }).click();
	await expect(role(dialog, 'document.title').locator('button[aria-expanded]')).toBeFocused();
	await expect(
		role(dialog, 'document.title').getByRole('checkbox', { name: 'namn' }),
	).toBeVisible();
	// Suggested: filled in and dashed, with why once opened; what the tables state is said, never asked.
	await expect(role(dialog, 'document.kind')).toHaveAttribute('data-suggested', 'true');
	const kind = await openRole(dialog, 'document.kind');
	await expect(kind.getByRole('radio', { name: 'video' })).toBeChecked();
	await expect(kind).toContainText(
		'The media types read from a sample of the rows name this kind.',
	);
	// The films' frame rate, the one pair of int32 columns named as a time base, filled in for the person to confirm.
	await expect(role(dialog, 'document.time_base')).toContainText('frame_num / frame_den');
	await role(dialog, 'document.time_base')
		.getByRole('button', { name: /^Confirm/ })
		.click();
	await expect(role(dialog, 'document.time_base')).not.toHaveAttribute('data-suggested');
	const stated = role(dialog, 'vectors.chunks.text_embedding');
	await expect(stated).toContainText('2 numbers, compared by cosine, embedding text');
	await expect(stated.getByRole('button')).toHaveCount(0);

	await answerFilms(dialog);
	// The row table chosen swaps in its own roles: its span and its indexed filter columns suggested.
	await expect(role(dialog, 'search.filterable')).toContainText('doc_id, doc_topic');
	await expect(role(dialog, 'search.time')).toContainText('start – end');
	await expect(save).toHaveAccessibleDescription(/suggestions are saved as they stand/);
	await save.click();

	await expect(dialog).toBeHidden();
	// The page is the media view now, without a reload: the plain table's rows are gone.
	await expect(page.getByRole('region', { name: 'Rows' })).toHaveCount(0);
	await expect(page.getByRole('searchbox', { name: /this dataset/ })).toBeVisible();
	await expect(described(page)).toHaveText(/^\s*Described by Olga, \d/);
	// The dock is as it stood before the edit, the schema no longer alone.
	await expect(page).not.toHaveURL(/max=/);
	// Described, it may be sent: the Results panel's Send now waits only for something to be listed.
	await expect(
		footer(page, 'Results').getByRole('button', { name: 'Send to a project' }),
	).toHaveAccessibleDescription(
		'Search, or select a region of the atlas, then send what is listed to a project.',
	);
	const put = (await callsOf(page, who)).filter((c) => c.method === 'PUT');
	expect(put.map((c) => [c.path, c.status])).toEqual([['/descriptors/lake~acme%24films', 200]]);
});

test('a refused save keeps the answers: a refused answer is marked on its choice, a lost race reads again', async ({
	page,
	context,
	consoleGuard,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(FILMS);
	const dialog = await describeFrom(page);
	await answerFilms(dialog);

	// The table lost a column between the read and the save, then someone else saved first: the door's two refusals,
	// answered to the spec's first two saves.
	consoleGuard.allowRefusal(
		422,
		/\/descriptors\//,
		'the spec answers a save as the door refuses a stale key',
	);
	consoleGuard.allowRefusal(
		409,
		/\/descriptors\//,
		'the spec answers a save as the door answers a lost race',
	);
	const answers = [
		{
			status: 422,
			body: problemBody(
				422,
				'Unprocessable Content',
				'answer-refused',
				'search.key_fields: chunk_id not among its candidates',
				{
					choice: 'search.key_fields',
				},
			),
		},
		{
			status: 409,
			body: problemBody(
				409,
				'Conflict',
				'conflicterror',
				"the description of dataset 'lake~acme$films' could not be saved: another description of it stands or has just changed. Read it again; if none shows, ask whoever manages the dataset",
			),
		},
	];
	await page.route('**/api/annotator/descriptors/**', (route) => {
		const next = route.request().method() === 'PUT' ? answers.shift() : undefined;
		return next
			? route.fulfill({ ...next, contentType: 'application/problem+json' })
			: route.fallback();
	});
	const save = dialog.getByRole('button', { name: 'Save description' });
	await save.click();

	// The role refused is opened, its refusal on it.
	const key = role(dialog, 'search.key_fields');
	await expect(key.getByRole('alert')).toHaveText(
		'search.key_fields: chunk_id not among its candidates',
	);
	await expect(key.getByRole('checkbox', { name: 'chunk_id' })).toBeChecked();

	await save.click();
	await expect(dialog.getByTestId('describe-refused')).toContainText(
		'This description could not be saved: the dataset’s description changed while you were editing, or one you cannot see is in place.',
	);
	await expect(key.getByRole('checkbox', { name: 'chunk_id' })).toBeChecked();
	await expect(role(dialog, 'scores.model')).toContainText('scorer-2');
	await save.click();
	await expect(dialog).toBeHidden();
});

test('a reader who may not write the tables is told why, and offered no form', async ({
	page,
	context,
}) => {
	await signIn(context, person('Reader'));
	await page.goto(FILMS);
	const why =
		'Only someone who may write every table the description names may change it, and you may not write chunk_frames, chunks, documents.';
	// The Schema panel offers the act disabled, with why.
	await expect(shown(page, 'Schema')).toContainText(UNDESCRIBED);
	const act = footer(page, 'Schema').getByRole('button', { name: 'Describe' });
	await expect(act).toHaveAccessibleDescription(why);
	await expect(act).toHaveAttribute('aria-disabled', 'true');
	await act.click({ force: true });
	await expect(editor(page)).toHaveCount(0);
	// Closed, the bar says it: no act there, and its detail leads with why.
	await page.getByRole('button', { name: 'Close Schema' }).click();
	await expect(statusBar(page)).toContainText(UNDESCRIBED);
	const bar = await description(page);
	await expect(bar.getByRole('paragraph').first()).toHaveText(why);
	await expect(bar.getByTestId('describe-refusal')).toHaveText(why);
	await expect(statusBar(page).getByRole('button', { name: /^Describe/ })).toHaveCount(0);
	// The description beside the tables is read only, and says who may set it in the same words.
	await bar.getByRole('button', { name: 'Show in Schema' }).click();
	const pane = page.getByRole('region', { name: 'Description', exact: true });
	await expect(pane.getByTestId('describe-refusal')).toHaveText(why);
	await expect(role(pane, 'document')).toContainText('documents.media_blob');
	await expect(role(pane, 'document').getByRole('button')).toHaveCount(0);
});

test('a saved description whose record cannot be read again is never shown as answers left empty', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/descriptors\//,
		'the annotator answers no read of the record after the save',
	);
	await signIn(context, person('Hedda'));
	await page.goto(FILMS);
	const dialog = await describeFrom(page);
	await answerFilms(dialog);
	await page.route('**/descriptors/*', (route) =>
		route.request().method() === 'GET'
			? route.fulfill({ status: 503, json: { detail: 'the annotator is busy' } })
			: route.fallback(),
	);
	await dialog.getByRole('button', { name: 'Save description' }).click();

	await expect(dialog).toBeHidden();
	await expect(statusBar(page)).toContainText('could not be read again (the annotator is busy)');
	const pane = page.getByRole('region', { name: 'Description', exact: true });
	await expect(pane.getByRole('alert')).toContainText('the annotator is busy');
	await expect(role(pane, 'search.key_fields')).toHaveCount(0);
});

test('a person’s description is edited from its answers, the page follows it at once, and it is cleared back to a plain table', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto(FILMS);
	const dialog = await describeFrom(page);
	await answerFilms(dialog);
	await dialog.getByRole('button', { name: 'Save description' }).click();
	await expect(dialog).toBeHidden();
	// The chunks are the items, and the films' atlas is over the chunks: the Atlas is fed.
	const atlas = page.getByRole('menu').getByRole('menuitem', { name: /^Atlas/ });
	/** The menu's Atlas as the saved description leaves it: the page is drawn afresh after a save, which closes a menu
	 *  opened before it. */
	const atlasIs = (judge: () => Promise<void>): Promise<void> =>
		expect(async () => {
			await page.keyboard.press('Escape');
			await datasetMenu(page);
			await judge();
		}).toPass();
	await atlasIs(() =>
		expect(atlas).not.toHaveAttribute('aria-disabled', 'true', { timeout: 1000 }),
	);
	await page.keyboard.press('Escape');

	// The schema names them, and its roles are no longer a suggestion.
	await expect(described(page)).toHaveText(/^\s*Described by Grace, \d/);
	await expect(page.getByRole('article', { name: 'documents' })).not.toContainText('suggested');
	await footer(page, 'Schema').getByRole('button', { name: 'Edit description' }).click();
	await expect(role(dialog, 'search.key_fields')).toContainText('doc_id, chunk_id');
	await expect(role(dialog, 'scores.model')).toContainText('scorer-2');
	// The frames become the items: no atlas is over them, so the page's own gate closes the Atlas, with no reload.
	await (await openRole(dialog, 'search')).getByText('chunk_frames', { exact: true }).click();
	const key = await openRole(dialog, 'search.key_fields');
	await key.getByRole('checkbox', { name: 'doc_id' }).click();
	await key.getByRole('checkbox', { name: 'chunk_id' }).click();
	await dialog.getByRole('button', { name: 'Save description' }).click();
	await expect(dialog).toBeHidden();
	await atlasIs(() =>
		expect(atlas).toHaveAccessibleDescription(
			'this dataset’s description names no x and y columns for an atlas of the table in view',
			{ timeout: 1000 },
		),
	);
	await expect(atlas).toHaveAttribute('aria-disabled', 'true');
	await page.keyboard.press('Escape');

	// Their places named, it is fed again. An x named alone waits for its y, which the save says.
	await footer(page, 'Schema').getByRole('button', { name: 'Edit description' }).click();
	const across = await openRole(dialog, 'search.atlas_x');
	await across.getByText('chunk_id', { exact: true }).click();
	const save = dialog.getByRole('button', { name: 'Save description' });
	await expect(save).toHaveAccessibleDescription(
		/^One answer left before it can be saved\s*Atlas y$/,
	);
	const up = await openRole(dialog, 'search.atlas_y');
	await up.getByText('frame_idx', { exact: true }).click();
	await save.click();
	await expect(dialog).toBeHidden();
	await expect(page.getByRole('article', { name: 'chunk_frames' })).toContainText('Atlas x');
	await atlasIs(() =>
		expect(atlas).not.toHaveAttribute('aria-disabled', 'true', { timeout: 1000 }),
	);
	await page.keyboard.press('Escape');

	const pane = page.getByRole('region', { name: 'Description', exact: true });
	await pane.getByRole('button', { name: 'Clear', exact: true }).click();
	await page
		.getByRole('alertdialog', { name: 'Clear the description?' })
		.getByRole('button', { name: 'Clear', exact: true })
		.click();
	await expect(shown(page, 'Schema')).toContainText(UNDESCRIBED);
	await expect(page.getByRole('region', { name: 'Rows' })).toBeVisible();
});

/** The Schema panel's own element: maximized, the dock's frame is a region of its name too. */
const schemaPanel = (page: Page): Locator => page.locator('[data-dock-panel="schema"]');

test('a role is given where the tables are, by the pointer on a card and by the keyboard in the list, and what is unsaved outlives the panel and is asked about on leaving', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	// The dataset's id typed into the address as it is written: the view the page writes there is not leaving.
	await page.goto('/datasets/lake~acme$films');
	const pane = await describeFrom(page);
	const cards = schemaPanel(page);
	const card = (table: string): Locator => cards.getByRole('article', { name: table, exact: true });

	// The table's own role, on its card's head: what it is, and the column that names its document, follow at once.
	await card('chunks').getByRole('button', { name: 'Use chunks as' }).click();
	await page
		.getByRole('list', { name: 'Roles for chunks' })
		.getByRole('checkbox', { name: 'Table of items' })
		.click();
	await page.keyboard.press('Escape');
	await expect(role(pane, 'search')).toContainText('chunks');
	await expect(card('chunks')).toContainText('Items');
	await expect(cards.locator('[data-schema-wire="chunks.doc_id>documents.doc_id"]')).toHaveCount(1);

	// A role opened beside the tables marks each column it could take, and one press takes it.
	await openRole(pane, 'search.key_fields');
	await expect(card('chunks').locator('[data-could]')).toHaveCount(2);
	const chunk = card('chunks').getByRole('button', { name: 'Item key: chunks.chunk_id' });
	await chunk.click();
	await expect(chunk).toHaveAttribute('aria-pressed', 'true');
	await expect(role(pane, 'search.key_fields')).toContainText('chunk_id');

	// The same in the list, by the keyboard alone.
	await role(pane, 'search.key_fields').locator('button[aria-expanded]').press('Enter');
	await cards.getByRole('button', { name: 'List', exact: true }).click();
	await cards
		.getByRole('table', { name: 'Tables and their fields' })
		.getByRole('button', { name: 'Use documents.namn as' })
		.press('Enter');
	const title = page
		.getByRole('list', { name: 'Roles for documents.namn' })
		.getByRole('checkbox', { name: 'Document title' });
	await title.press('Space');
	await expect(title).toBeChecked();
	await page.keyboard.press('Escape');
	await expect(role(pane, 'document.title')).toContainText('namn');
	await expect(pane.getByRole('button', { name: 'Save description' })).toBeEnabled();

	// The panel mounted again, beside the others, holds every answer.
	await page.getByRole('button', { name: /^Restore/ }).click();
	await expect(page.getByRole('region', { name: 'Rows' })).toBeVisible();
	await expect(role(pane, 'search.key_fields')).toContainText('chunk_id');

	// Leaving asks, and staying keeps them.
	await page.getByRole('link', { name: 'Datasets', exact: true }).first().click();
	const leaving = page.getByRole('alertdialog', { name: 'Leave without saving the description?' });
	await leaving.getByRole('button', { name: 'Keep editing' }).click();
	await expect(role(pane, 'document.title')).toContainText('namn');
	await pane.getByRole('button', { name: 'Cancel', exact: true }).click();
	await page
		.getByRole('alertdialog', { name: 'Drop your changes?' })
		.getByRole('button', { name: 'Drop changes' })
		.click();
	await expect(editor(page)).toHaveCount(0);
	await expect(shown(page, 'Schema')).toContainText(UNDESCRIBED);
	await page.getByRole('link', { name: 'Datasets', exact: true }).first().click();
	await expect(page).toHaveURL(/\/datasets$/);
});

test('a pipeline’s stamp is overridden by who may describe the dataset, which says where they differ and gives it back', async ({
	page,
	context,
}) => {
	await signIn(context, person('Curator'));
	await page.goto('/datasets/lake~acme%24letters?panel=schema');
	await expect(described(page)).toHaveText(/^\s*Described by its pipeline\s*$/);
	await footer(page, 'Schema').getByRole('button', { name: 'Edit description' }).click();

	// It starts from the stamp's own answers, none of them a suggestion.
	const pane = editor(page);
	await expect(role(pane, 'search.key_fields')).toContainText('doc_id, chunk_id');
	await expect(pane.locator('[data-suggested]')).toHaveCount(0);
	const titles = await openRole(pane, 'search.title');
	await titles.getByRole('checkbox', { name: 'text' }).click();
	// A table's rows are looked at with the editor beside them.
	const cards = schemaPanel(page);
	await cards.getByRole('button', { name: 'Open rows of documents' }).click();
	await expect(cards.getByRole('navigation', { name: 'Where in the schema' })).toBeVisible();
	await expect(role(pane, 'search.title')).toContainText('title, text');
	await cards.getByRole('button', { name: 'Schema', exact: true }).click();
	await pane.getByRole('button', { name: 'Save description' }).click();

	await expect(described(page)).toHaveText(/^\s*Described by Curator, \d/);
	const read = page.getByRole('region', { name: 'Description', exact: true });
	await expect(read.getByTestId('overrides')).toHaveText(
		'It stands over the pipeline’s stamp, and differs in Item title.',
	);
	await expect(read.getByTestId('stamp-changed')).toHaveCount(0);

	await read.getByRole('button', { name: 'Use the pipeline’s again' }).click();
	await page
		.getByRole('alertdialog', { name: 'Use the pipeline’s description again?' })
		.getByRole('button', { name: 'Use the pipeline’s' })
		.click();
	await expect(described(page)).toHaveText(/^\s*Described by its pipeline\s*$/);
	await expect(read).toContainText('Given by the pipeline that wrote the tables');
	await expect(read.getByTestId('overrides')).toHaveCount(0);
});

test('the status bar says how many tables a dataset holds and when they were last written, and that nothing describes one only while no Schema panel does', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	const bar = statusBar(page);
	const said = (tables: string): RegExp =>
		new RegExp(`^\\s*${tables}, last written 1 December 2026, \\d\\d:\\d\\d\\s*$`);

	await page.goto('/datasets/lake~acme%24letters');
	await expect(bar).toHaveText(said('6 tables'));

	// Not described, which the Schema panel beside its rows says at its own foot.
	await page.goto('/datasets/archive~field%24survey');
	await expect(shown(page, 'Schema')).toContainText(UNDESCRIBED);
	await expect(bar).toHaveText(said('1 table'));
	await tablesRead(page).click();
	const tables = page.getByRole('dialog', { name: 'Tables and versions' });
	await expect(tables.getByRole('list', { name: 'Tables and versions' })).toHaveText(
		/observations\s*version 3/,
	);
	await page.keyboard.press('Escape');

	// With that panel closed the bar says it, and offers it to who may describe the dataset, whose editor it opens.
	await page.goto(FILMS);
	await page.getByRole('button', { name: 'Close Schema' }).click();
	await expect(bar).toContainText(UNDESCRIBED);
	await expect(bar).toContainText('3 tables, last written');
	await bar.getByRole('button', { name: 'Describe', exact: true }).click();
	await expect(role(editor(page), 'search')).toBeVisible();
	await expect(bar).not.toContainText(UNDESCRIBED);

	// A page that says nothing of where it stands has no bar.
	await page.goto('/datasets');
	await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
	await expect(bar).toHaveCount(0);
});

/** Write `table` of `dataset` again at `version`, for `who`'s reads alone. */
async function write(
	page: Page,
	who: { sub: string },
	dataset: string,
	table: string,
	version: number,
	/** How often the table was made again under its name by then. */
	made = 0,
): Promise<void> {
	const written = await page.request.post(
		`${EDGE}/api/viewer/__write?${new URLSearchParams({ sub: who.sub, dataset, table, version: String(version), made: String(made) })}`,
	);
	expect(written.ok()).toBe(true);
}

/** Wait until the Atlas, where the page shows one, has read its points: a version taken from under a read still in
 *  flight is rightly refused, which a test of what the reader does next would meet or not by how fast the map read. */
async function mapRead(page: Page): Promise<void> {
	if (await page.getByRole('region', { name: 'Atlas' }).isVisible())
		await expect(shown(page, 'Atlas')).toHaveText(/^\d+ points?/);
}

/** Remove `who`'s versions of `table` below `below`, as a cleanup does. */
async function cleanUp(
	page: Page,
	who: { sub: string },
	dataset: string,
	table: string,
	below: number,
): Promise<void> {
	await mapRead(page);
	const cleaned = await page.request.post(
		`${EDGE}/api/viewer/__cleanup?${new URLSearchParams({ sub: who.sub, dataset, table, below: String(below) })}`,
	);
	expect(cleaned.ok()).toBe(true);
}

/** How long after a dataset's page opens it asks for its tables' latest versions the first time
 *  (`#lib/dock/newer-versions.svelte.ts`). */
const FIRST_CHECK_MS = 5_000;

/** Hold every check of newer versions the page makes until the returned function is called: one made in between,
 *  whenever the page's own clock, running at the spec's speed, made it, answers what the spec did before the call. */
async function holdChecks(page: Page): Promise<() => void> {
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/versions(\?|$)/, async (route) => {
		await held;
		await route.fallback();
	});
	return release;
}

/** A read of the plain table's rows (or, with `row`, of one row) at `version`. */
const rowsAt = (page: Page, version: number, row?: number) =>
	page.waitForRequest((req) => {
		const url = new URL(req.url());
		const path = `/tables/observations/rows${row === undefined ? '' : `/${row}`}`;
		return url.pathname.endsWith(path) && url.searchParams.get('version') === versionAt(version);
	});

test('a table written again while the page is open is said to have a newer version, and Refresh reads the page at it as the reader left it', async ({
	page,
	context,
}) => {
	const who = person('Ken');
	await signIn(context, who);
	// The page's clock is the spec's to move: the page asks for the latest versions every two minutes while it is shown.
	await page.clock.install();
	await page.goto('/datasets/archive~field%24survey');
	const rows = page.getByRole('region', { name: 'Rows' });
	const table = rows.getByRole('table');
	await expect(table.getByRole('row')).toHaveCount(5);
	const bar = statusBar(page);
	await expect(tablesRead(page)).toContainText('1 table, last written');
	// Sorted, and a row open.
	await rows.getByRole('button', { name: 'n', exact: true }).click();
	await rows.getByRole('button', { name: 'n', exact: true }).click();
	const sorted = table.getByRole('columnheader', { name: /^n integer$/ });
	await expect(sorted).toHaveAttribute('aria-sort', 'descending');
	await table.getByRole('row', { name: /salt in the harbour/ }).click();
	const row = page.getByRole('region', { name: 'Values', exact: true });
	await expect(row).toContainText('salt in the harbour');

	const asked = async (): Promise<number> =>
		(await callsOf(page, who)).filter((c) => c.path.endsWith('/versions')).length;
	// The page's first check, shortly after it opens, finds nothing newer.
	await wait(page, FIRST_CHECK_MS);
	await expect.poll(asked).toBe(1);
	await expect(bar).not.toContainText('newer version');
	await write(page, who, 'archive~field$survey', 'observations', 4);
	await wait(page, 120_000);
	await expect(bar).toContainText('A newer version of observations exists');
	expect(await asked()).toBe(2);

	const rereadRows = rowsAt(page, 4);
	const rereadRow = rowsAt(page, 4, 0);
	await bar.getByRole('button', { name: 'Refresh' }).click();
	await Promise.all([rereadRows, rereadRow]);
	await expect(bar).not.toContainText('newer version');
	// The reader's page is as they left it, at the newer version, and the focus is on what it now reads.
	await expect(sorted).toHaveAttribute('aria-sort', 'descending');
	await expect(table.getByRole('row').nth(1)).toContainText('salt and grain');
	await expect(row).toContainText('salt in the harbour');
	const tables = tablesRead(page);
	await expect(tables).toBeFocused();

	// A search, through a second Refresh.
	await rows.getByRole('searchbox').fill('salt');
	await rows.getByRole('searchbox').press('Enter');
	await expect(table.getByRole('row')).toHaveCount(3);
	await write(page, who, 'archive~field$survey', 'observations', 5);
	await wait(page, 120_000);
	await expect(bar).toContainText('A newer version of observations exists');
	const searched = page.waitForRequest((req) => {
		const url = new URL(req.url());
		return url.searchParams.get('q') === 'salt' && url.searchParams.get('version') === versionAt(5);
	});
	await bar.getByRole('button', { name: 'Refresh' }).click();
	await searched;
	await expect(rows.getByRole('searchbox')).toHaveValue('salt');
	await expect(table.getByRole('row')).toHaveCount(3);
	await tables.click();
	await expect(page.getByRole('list', { name: 'Tables and versions' })).toHaveText(
		/observations\s*version 5/,
	);
});

test('a check for newer versions asked for says so while it asks and what it came to, keeps the focus, and moves no panel', async ({
	consoleGuard,
	page,
	context,
}) => {
	const versions = /\/api\/viewer\/api\/datasets\/[^/]+\/versions(\?|$)/;
	consoleGuard.allowRefusal(503, versions, 'the test has one check for newer versions fail');
	const who = person('Mira');
	await signIn(context, who);
	await page.goto('/datasets/archive~field%24survey');
	const table = page.getByRole('region', { name: 'Rows' }).getByRole('table');
	await expect(table).toBeVisible();
	const bar = statusBar(page);
	await expect(tablesRead(page)).toContainText('1 table, last written');

	await tablesRead(page).click();
	const dialog = page.getByRole('dialog', { name: 'Tables and versions' });
	const check = dialog.getByRole('button', { name: 'Check for newer versions' });
	const outcome = dialog.getByRole('status');
	await page.route(
		versions,
		(route) => route.fulfill({ status: 503, json: { detail: 'the catalog did not answer' } }),
		{ times: 1 },
	);
	await check.click();
	await expect(outcome).toHaveText('It could not be checked: the catalog did not answer');
	await check.click();
	await expect(outcome).toHaveText(/^No newer version, checked \d\d:\d\d$/);

	await write(page, who, 'archive~field$survey', 'observations', 4);
	// The check is held until the test lets it answer, so what the button says while it asks is seen.
	const answer = await holdChecks(page);
	await check.focus();
	await page.keyboard.press('Enter');
	const checking = dialog.getByRole('button', { name: 'Checking for newer versions…' });
	await expect(checking).toHaveAttribute('aria-disabled', 'true');
	// Unavailable, it keeps the focus, so Escape closes the popover the reader is in; pressed again it asks nothing more.
	await expect(checking).toBeFocused();
	await page.keyboard.press('Enter');
	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();
	await tablesRead(page).click();
	await expect(checking).toBeVisible();
	answer();
	await expect(dialog.getByRole('list', { name: 'Tables and versions' })).toHaveText(
		/observations\s*version 3, newer 4\s+written \d/,
	);
	// The list says it: the line beside the button says what a check came to only where the list does not.
	await expect(outcome).toHaveText('');
	await expect(check).not.toHaveAttribute('aria-disabled', 'true');
	await expect(bar).toContainText('A newer version of observations exists');
	// Nothing read again: the page still reads version 3 until its Refresh.
	await expect(table.getByRole('row')).not.toHaveCount(0);
	expect(
		(await callsOf(page, who)).filter(
			(c) => c.path.includes('/rows') && c.query?.includes(encodeURIComponent(versionAt(4))),
		),
	).toEqual([]);
});

test('a reader coming back to the page is told of a newer version at once', async ({
	page,
	context,
}) => {
	const who = person('Lena');
	await signIn(context, who);
	await page.clock.install();
	await page.goto('/datasets/archive~field%24survey');
	await expect(page.getByRole('region', { name: 'Rows' }).getByRole('table')).toBeVisible();
	const bar = statusBar(page);
	await expect(tablesRead(page)).toContainText('1 table, last written');
	const checks = async (): Promise<number> =>
		(await callsOf(page, who)).filter((c) => c.path.endsWith('/versions')).length;
	await wait(page, FIRST_CHECK_MS);
	await expect.poll(checks).toBe(1);
	await write(page, who, 'archive~field$survey', 'observations', 4);
	// Away for longer than a return waits between asks, and far less than the page's turn.
	await page.clock.fastForward(15_000);
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await expect(bar).toContainText('A newer version of observations exists');
});

test('a page opened on a dataset the viewer holds at an older version is told of the newer one by its first check', async ({
	page,
	context,
}) => {
	const who = person('Quinn');
	await signIn(context, who);
	await page.clock.install();
	await page.goto('/datasets/archive~field%24survey');
	await expect(page.getByRole('region', { name: 'Rows' }).getByRole('table')).toBeVisible();
	// Away, the table written meanwhile, and back by its link: the viewer still holds the reader's open of it, so the
	// page opens at the version that open holds, and its facts ask the catalog nothing.
	await page.getByRole('link', { name: 'Datasets', exact: true }).first().click();
	await expect(page).toHaveURL(/\/datasets$/);
	await write(page, who, 'archive~field$survey', 'observations', 4);
	await page
		.getByRole('region', { name: 'Field archive' })
		.getByRole('link', { name: /^Survey\b/ })
		.click();
	const bar = statusBar(page);
	await tablesRead(page).click();
	await expect(page.getByRole('list', { name: 'Tables and versions' })).toHaveText(
		/observations\s*version 3/,
	);
	await page.keyboard.press('Escape');
	await wait(page, FIRST_CHECK_MS);
	await expect(bar).toContainText('A newer version of observations exists');
});

test('after a Refresh, the dataset opened again on a replica that holds it behind is read at the refreshed version', async ({
	page,
	context,
}) => {
	const who = person('Rhea');
	await signIn(context, who);
	await page.clock.install();
	await page.goto('/datasets/archive~field%24survey');
	await expect(page.getByRole('region', { name: 'Rows' }).getByRole('table')).toBeVisible();
	const bar = statusBar(page);
	await write(page, who, 'archive~field$survey', 'observations', 4);
	await wait(page, FIRST_CHECK_MS);
	await expect(bar).toContainText('A newer version of observations exists');
	await bar.getByRole('button', { name: 'Refresh' }).click();
	await expect(bar).not.toContainText('newer version');

	// Away, and back by its link once the page's last read of the facts is no longer reused, answered now by a replica
	// that holds the reader's open at the version the page first opened at.
	await page.getByRole('link', { name: 'Datasets', exact: true }).first().click();
	await expect(page).toHaveURL(/\/datasets$/);
	const replica = await page.request.post(
		`${EDGE}/api/viewer/__replica?${new URLSearchParams({ sub: who.sub })}`,
	);
	expect(replica.ok()).toBe(true);
	await page.clock.fastForward(2_000);
	await page
		.getByRole('region', { name: 'Field archive' })
		.getByRole('link', { name: /^Survey\b/ })
		.click();
	await tablesRead(page).click();
	await expect(page.getByRole('list', { name: 'Tables and versions' })).toHaveText(
		/observations\s*version 4/,
	);
});

test('a page whose first check finds the viewer holds the dataset no more reads its facts once and is told of the newer version', async ({
	page,
	context,
}) => {
	const who = person('Sven');
	await signIn(context, who);
	await page.clock.install();
	await page.goto('/datasets/archive~field%24survey');
	await expect(page.getByRole('region', { name: 'Rows' }).getByRole('table')).toBeVisible();
	const bar = statusBar(page);
	await expect(tablesRead(page)).toContainText('1 table, last written');
	const release = await holdChecks(page);
	const unheld = await page.request.post(
		`${EDGE}/api/viewer/__unheld?${new URLSearchParams({ sub: who.sub })}`,
	);
	expect(unheld.ok()).toBe(true);
	await write(page, who, 'archive~field$survey', 'observations', 4);
	release();
	await wait(page, FIRST_CHECK_MS);
	await expect(bar).toContainText('A newer version of observations exists');
});

test('Refresh on a described dataset brings the graph to the newer versions', async ({
	page,
	context,
}) => {
	const who = person('Mona');
	await signIn(context, who);
	await page.clock.install();
	const subgraphs = (): Promise<number> =>
		callsOf(page, who).then(
			(calls) => calls.filter((c) => c.path === '/api/graph/subgraph').length,
		);
	await page.goto('/datasets/lake~acme%24letters');
	await page.getByRole('tab', { name: /^Graph/ }).click();
	await expect(page.getByRole('region', { name: 'Graph' })).toBeVisible();
	await expect.poll(subgraphs).toBe(1);
	const bar = statusBar(page);
	const release = await holdChecks(page);
	await write(page, who, 'lake~acme$letters', 'chunks', 99);
	release();
	await wait(page, FIRST_CHECK_MS);
	await expect(bar).toContainText('A newer version of chunks exists');
	await bar.getByRole('button', { name: 'Refresh' }).click();
	await expect(bar).not.toContainText('newer version');
	await expect.poll(subgraphs).toBe(2);
});

/** The letters' graph's tables, as a page that opened at their first version names them. */
const GRAPH_AT = ['chunks', 'entities', 'mentions', 'relationships'].map(
	(table) => `kg_${table}@${versionAt(1)}`,
);

test('a described dataset written again changes no panel until Refresh, and every read names the versions the page opened at', async ({
	page,
	context,
}) => {
	const who = person('Petra');
	await signIn(context, who);
	await page.clock.install();
	await page.goto('/datasets/lake~acme%24letters');
	const bar = statusBar(page);
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	const release = await holdChecks(page);
	await write(page, who, 'lake~acme$letters', 'documents', 4);
	release();

	// A search made since names the versions the page opened at, and the list is still the one read then.
	const asked = page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/api/search'));
	await page.getByRole('searchbox').fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	expect(new URL((await asked).url()).searchParams.getAll('at')).toEqual([
		`chunks@${versionAt(3)}`,
		`documents@${versionAt(3)}`,
		...GRAPH_AT,
	]);
	await page.getByRole('searchbox').fill('');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');

	// The bar's Refresh moves the page to the newer versions together.
	await wait(page, FIRST_CHECK_MS);
	await expect(bar).toContainText('A newer version of documents exists');
	const moved = page.waitForRequest((req) =>
		new URL(req.url()).pathname.endsWith('/api/documents'),
	);
	/** The pictures asked a link for since, as each request named them. */
	const signed: string[] = [];
	page.on('request', (req) => {
		if (!new URL(req.url()).pathname.endsWith('/api/signed-media')) return;
		const { items } = req.postDataJSON() as { items: unknown[] };
		signed.push(...items.map((item) => JSON.stringify(item)));
	});
	// Past the second in which a settled read is reused, on the page's wall clock too: the Refresh's own reads are what
	// is counted. Its descriptor takes longer than that second to come, as a busy viewer's does.
	await page.clock.fastForward(2_000);
	await page.route(/\/api\/datasets\/[^/]+\/descriptor(\?|$)/, async (route) => {
		await page.clock.fastForward(2_000);
		await route.fallback();
	});
	const before = (await callsOf(page, who)).length;
	await bar.getByRole('button', { name: 'Refresh' }).click();
	expect(new URL((await moved).url()).searchParams.getAll('at')).toEqual([
		`chunks@${versionAt(3)}`,
		`documents@${versionAt(4)}`,
		...GRAPH_AT,
	]);
	await expect(shown(page, 'Results')).toHaveText('1–4 of 4 documents');
	await expect(bar).not.toContainText('newer version');
	// The Refresh reads the facts, the descriptor and the documents once each, and signs each picture listed once.
	const refreshed = (await callsOf(page, who)).slice(before).map((c) => c.path);
	expect(
		[
			'/api/datasets/lake~acme$letters',
			'/api/datasets/lake~acme$letters/descriptor',
			'/api/documents',
		].map((path) => refreshed.filter((p) => decodeURIComponent(p) === path).length),
	).toEqual([1, 1, 1]);
	expect(signed.length).toBeGreaterThan(0);
	expect(signed).toEqual([...new Set(signed)]);
});

test('a read of a version cleanup removed is said once in each panel that met it, and one Refresh brings them all to the latest', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		410,
		/\/api\/(search\/api\/search|viewer\/api\/(doc-chunks|graph\/))/,
		'the test removes the version of the chunks the page reads at, which the viewer and search refuse 410',
	);
	const who = person('Quinn');
	await signIn(context, who);
	await page.clock.install();
	await page.goto('/datasets/lake~acme%24letters');
	const bar = statusBar(page);
	const results = page.getByRole('region', { name: 'Results' });
	const player = page.getByRole('region', { name: 'Player' });
	const graph = page.getByRole('region', { name: 'Graph' });
	const documents = page.getByRole('list', { name: 'Documents' });
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await documents.getByRole('button', { name: /A map of the harbour/ }).click();
	await expect(player.getByRole('heading', { name: 'A map of the harbour' })).toBeVisible();
	// The page's first check of newer versions has run and found none: the bar says what a later read meets by itself.
	const checks = (): Promise<number> =>
		callsOf(page, who).then((calls) => calls.filter((c) => c.path.endsWith('/versions')).length);
	await wait(page, FIRST_CHECK_MS);
	await expect.poll(checks).toBe(1);
	await write(page, who, 'lake~acme$letters', 'chunks', 4);
	await cleanUp(page, who, 'lake~acme$letters', 'chunks', 4);

	// The Player opens another letter, the Graph is first shown, and a search is made: each read meets the gone version,
	// and each panel says so once, with no Try again (the search, failing, leaves the Player nothing open).
	const note = 'This version is gone. Refresh reads the latest.';
	const saysItOnce = async (panel: Locator): Promise<void> => {
		await expect(panel.getByRole('alert')).toHaveText(note);
		await expect(panel.getByRole('button', { name: 'Try again' })).toHaveCount(0);
	};
	await documents.getByRole('button', { name: /A letter about the harvest/ }).click();
	await saysItOnce(player);
	await page.getByRole('tab', { name: /^Graph/ }).click();
	await saysItOnce(graph);
	await page.getByRole('searchbox').fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	await saysItOnce(results);
	await expect(bar).toContainText('Version 3 of chunks is gone');

	await graph.getByRole('button', { name: 'Refresh' }).click();
	await expect(bar).not.toContainText('is gone');
	await expect(page.getByText(note)).toHaveCount(0);
	for (const panel of [results, player, graph])
		await expect(panel.getByRole('alert')).toHaveCount(0);
	await expect(results.getByRole('listitem').first()).toBeVisible();
});

test('a version gone met on one dataset is said of that dataset alone, not of another read at the same versions', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		410,
		/(\/api\/search\/api\/search|dataset=lake%7Eacme%24maps)/,
		'the test removes the version of the maps’ chunks the page reads at, which the viewer and search refuse 410',
	);
	const who = person('Rhea');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24maps');
	const bar = statusBar(page);
	await expect(tablesRead(page)).toContainText('5 tables');
	await write(page, who, 'lake~acme$maps', 'chunks', 3);
	await cleanUp(page, who, 'lake~acme$maps', 'chunks', 3);
	await page.getByRole('searchbox').fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	await expect(bar).toContainText('Version 2 of chunks is gone');

	// The reels are read at the same versions as the maps were (chunks@2, documents@2): opened in the same page life,
	// their page says nothing is gone.
	await page.evaluate((href) => {
		const link = document.createElement('a');
		link.href = href;
		document.body.append(link);
		link.click();
	}, '/datasets/lake~acme%24reels');
	await expect(page).toHaveURL(/\/datasets\/lake~acme%24reels/);
	await expect(tablesRead(page)).toContainText('2 tables');
	await expect(bar).not.toContainText('is gone');
});

test('a page opened on versions its open holds that cleanup removed says so and offers Refresh, not that the dataset is missing', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		410,
		/\/api\/viewer\/api\/datasets\/[^/]+\/descriptor/,
		'the test removes the version of the chunks the reader’s open holds, which the descriptor door refuses 410',
	);
	const who = person('Sami');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters');
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await write(page, who, 'lake~acme$letters', 'chunks', 4);
	await cleanUp(page, who, 'lake~acme$letters', 'chunks', 4);

	// A new page life: its facts are the versions the reader's open holds, chunks@3, which the descriptor is refused at.
	await page.reload();
	await expect(
		page.getByText('Version 3 of chunks is gone. Refresh reads the latest.'),
	).toBeVisible();
	await expect(page.getByText(/No dataset .* that you can see/)).toHaveCount(0);
	await expect(statusBar(page)).toContainText('Version 3 of chunks is gone');

	await page.getByRole('button', { name: 'Refresh' }).first().click();
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await expect(statusBar(page)).not.toContainText('is gone');
	await expect(
		page.getByText('Version 3 of chunks is gone. Refresh reads the latest.'),
	).toHaveCount(0);
});

test('an entity searched for at a gone version says so in the Graph, with no count of what it drew before', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		410,
		/\/api\/viewer\/api\/graph\/search/,
		'the test removes the version of the chunks the page reads at, which the graph’s search refuses 410',
	);
	const who = person('Tove');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters?panel=graph');
	const graph = page.getByRole('region', { name: 'Graph' });
	await expect(shown(page, 'Graph')).toHaveText(/entit/);
	await write(page, who, 'lake~acme$letters', 'chunks', 4);
	await cleanUp(page, who, 'lake~acme$letters', 'chunks', 4);

	await graph.getByRole('combobox', { name: 'Search entities' }).fill('harbour');
	await expect(graph.getByRole('alert')).toHaveText(
		'This version is gone. Refresh reads the latest.',
	);
	await expect(graph.getByText(/\d+ entit/)).toHaveCount(0);
	await graph.getByRole('button', { name: 'Refresh' }).click();
	await expect(graph.getByRole('alert')).toHaveCount(0);
	await expect(shown(page, 'Graph')).toHaveText(/entit/);
});

test('a table made again under its name is said so, though it counts fewer versions, and Refresh reads the new one', async ({
	page,
	context,
}) => {
	const who = person('Ulla');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters');
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await mapRead(page);
	const bar = statusBar(page);
	await write(page, who, 'lake~acme$letters', 'chunks', 1, 1);
	await bar.getByRole('button', { name: /^Tables and versions/ }).click();
	const dialog = page.getByRole('dialog', { name: 'Tables and versions' });
	await dialog.getByRole('button', { name: 'Check for newer versions' }).click();
	await expect(dialog.getByRole('list', { name: 'Tables and versions' })).toHaveText(
		/chunks\s*version 3, made again, now version 1\s+written \d/,
	);
	await page.keyboard.press('Escape');
	await expect(bar).toContainText('chunks was made again');

	const moved = page.waitForRequest((req) =>
		new URL(req.url()).pathname.endsWith('/api/documents'),
	);
	await bar.getByRole('button', { name: 'Refresh' }).click();
	expect(new URL((await moved).url()).searchParams.getAll('at')).toEqual([
		`chunks@${versionAt(1, 1)}`,
		`documents@${versionAt(3)}`,
		...GRAPH_AT,
	]);
	await expect(bar).not.toContainText('made again');
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
});

test('a table the description names since the page opened is said in the bar to be newer than the page', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		410,
		/\/api\/viewer\/api\/doc-chunks/,
		'the test answers the document’s parts as the viewer refuses versions that predate a table',
	);
	await signIn(context, person('Vera'));
	await page.goto('/datasets/lake~acme%24letters');
	await page.route(/\/api\/viewer\/api\/doc-chunks/, (route) =>
		route.fulfill({
			status: 410,
			contentType: 'application/problem+json',
			body: problemBody(410, 'Gone', 'version-gone', 'the versions this read names predate table', {
				table: 'chunks',
			}),
		}),
	);
	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A map of the harbour/ })
		.click();
	await expect(statusBar(page)).toContainText('chunks is newer than this page');
	await expect(statusBar(page).getByRole('button', { name: 'Refresh' })).toBeVisible();
});

test('a plain dataset opened again from its link starts afresh: the sort and the row open are not carried', async ({
	page,
	context,
}) => {
	const who = person('Nils');
	await signIn(context, who);
	await page.goto('/datasets/archive~field%24survey');
	const rows = page.getByRole('region', { name: 'Rows' });
	const table = rows.getByRole('table');
	await rows.getByRole('button', { name: 'n', exact: true }).click();
	const sorted = table.getByRole('columnheader', { name: /^n integer$/ });
	await expect(sorted).toHaveAttribute('aria-sort', 'ascending');
	await table.getByRole('row', { name: /salt in the harbour/ }).click();
	await expect(page.getByRole('region', { name: 'Values', exact: true })).toBeVisible();

	// Away, the table written meanwhile, and back by the dataset's bare link in the list, in the same page life.
	await page.getByRole('link', { name: 'Datasets', exact: true }).first().click();
	await expect(page).toHaveURL(/\/datasets$/);
	await write(page, who, 'archive~field$survey', 'observations', 4);
	await page
		.getByRole('region', { name: 'Field archive' })
		.getByRole('link', { name: /^Survey\b/ })
		.click();
	await expect(page).toHaveURL(/\/datasets\/archive~field%24survey/);
	await expect(table.getByRole('row')).toHaveCount(5);
	await expect(sorted).not.toHaveAttribute('aria-sort', 'ascending');
	await expect(page.getByRole('region', { name: 'Values', exact: true })).toHaveCount(0);
});

test('Escape closes the row open on a plain table, whose place in the dock the next row opened takes again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Nils'));
	await page.goto('/datasets/archive~field%24survey');
	const table = page.getByRole('region', { name: 'Rows' }).getByRole('table');
	const row = page.getByRole('region', { name: 'Values', exact: true });
	await table.getByRole('row', { name: /salt in the harbour/ }).click();
	await expect(row).toContainText('salt in the harbour');
	const opened = await dockGroups(page);

	await page.keyboard.press('Escape');
	await expect(row).toHaveCount(0);
	expect(await dockGroups(page)).toEqual([['Rows'], ['Schema']]);

	await table.getByRole('row', { name: /salt and grain/ }).click();
	await expect(row).toContainText('salt and grain');
	expect(await dockGroups(page)).toEqual(opened);
});

test('a plain table left with its row maximized opens again on its rows, and the next row takes the whole dock as that one did, Escape giving the reader’s place in the rows back and Restore each panel its own', async ({
	page,
	context,
}) => {
	// Short enough that the rows scroll.
	await page.setViewportSize({ width: 1280, height: 320 });
	await signIn(context, person('Nils'));
	await page.goto('/datasets/archive~field%24survey');
	const table = page.getByRole('region', { name: 'Rows' }).getByRole('table');
	const row = page.locator('[data-dock-panel="row"]');
	const nothingOpen = [['Rows'], ['Schema']];
	await table.getByRole('row', { name: /salt in the harbour/ }).click();
	await expect(row).toContainText('salt in the harbour');
	// No address names a plain table's row, so opened again there is nothing for its panel to show.
	await page.reload();
	await expect(table.getByRole('row')).toHaveCount(5);
	expect(await dockGroups(page)).toEqual(nothingOpen);

	await table.getByRole('row', { name: /salt in the harbour/ }).click();
	await page.getByRole('button', { name: 'Maximize Values', exact: true }).click();
	await expect(table).toHaveCount(0);
	// The second reload opens what the first one left.
	for (const time of ['first', 'second']) {
		await page.reload();
		await expect(table.getByRole('row'), `the rows after the ${time} reload`).toHaveCount(5);
		expect(await dockGroups(page)).toEqual(nothingOpen);
	}

	const last = table.getByRole('row', { name: /letters from the governor/ });
	await last.focus();
	const scrolled = () => table.evaluate((el) => el.parentElement!.scrollTop);
	await expect.poll(scrolled).toBeGreaterThan(0);
	const place = await scrolled();
	await page.keyboard.press('Enter');
	await expect(row).toContainText('letters from the governor');
	await expect(table).toHaveCount(0);
	await expect(row).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(last).toBeFocused();
	expect(await scrolled()).toBe(place);

	await page.keyboard.press('Enter');
	await expect(row).toContainText('letters from the governor');
	await page.getByRole('button', { name: 'Restore' }).click();
	await expect(last).toBeFocused();
	expect(await dockGroups(page)).toEqual([...nothingOpen, ['Values']]);
});

test('a dataset opened again after a write opens with its default view', async ({
	page,
	context,
}) => {
	const who = person('Olive');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters');
	const picker = page.getByRole('button', { name: /^View: / });
	await expect(page.getByRole('tab', { name: /^Graph/ })).toBeVisible();
	// A view without the graph, made the default; then the graph is brought back.
	await page.getByRole('button', { name: 'Close Graph' }).click();
	await expect(page.getByRole('tab', { name: /^Graph/ })).toHaveCount(0);
	await picker.click();
	await page.getByRole('menuitem', { name: 'New view…' }).click();
	await page.getByLabel('View name').fill('No graph');
	await page.getByLabel('View name').press('Enter');
	await expect(picker).toHaveAccessibleName('View: No graph');
	await picker.click();
	await page
		.getByRole('menu')
		.getByRole('menuitemcheckbox', { name: 'Make default: No graph' })
		.click();
	await page.keyboard.press('Escape');
	await (await datasetMenu(page)).getByRole('menuitem', { name: /^Graph/ }).click();
	await expect(page.getByRole('tab', { name: /^Graph/ })).toBeVisible();

	await page.getByRole('link', { name: 'Datasets', exact: true }).first().click();
	await expect(page).toHaveURL(/\/datasets$/);
	await write(page, who, 'lake~acme$letters', 'chunks', 7);
	await page
		.getByRole('list', { name: 'Datasets in The lakehouse' })
		.getByRole('link', { name: /^Letters\b/ })
		.click();
	await expect(page).toHaveURL(/\/datasets\/lake~acme%24letters/);
	await expect(picker).toHaveAccessibleName('View: No graph');
	await expect(page.getByRole('tab', { name: /^Graph/ })).toHaveCount(0);
});

test('where the viewer no longer holds the dataset, a reader coming back is told by its facts, and a timed check reads nothing', async ({
	page,
	context,
}) => {
	const who = person('Pia');
	await signIn(context, who);
	await page.clock.install();
	await page.goto('/datasets/archive~field%24survey');
	await expect(page.getByRole('region', { name: 'Rows' }).getByRole('table')).toBeVisible();
	const bar = statusBar(page);
	await expect(tablesRead(page)).toContainText('1 table, last written');
	const asked = async (path: (p: string) => boolean): Promise<number> =>
		(await callsOf(page, who)).filter((c) => path(c.path)).length;
	const facts = (p: string): boolean => /\/api\/datasets\/[^/]+$/.test(p);
	const checks = (p: string): boolean => p.endsWith('/versions');
	// The page's first check, shortly after it opens, while the viewer holds the dataset.
	await wait(page, FIRST_CHECK_MS);
	await expect.poll(() => asked(checks)).toBe(1);
	const unheld = await page.request.post(
		`${EDGE}/api/viewer/__unheld?${new URLSearchParams({ sub: who.sub })}`,
	);
	expect(unheld.ok()).toBe(true);
	await write(page, who, 'archive~field$survey', 'observations', 4);

	// A timed check answered `held` false: nothing else is read, and nothing is said.
	const factsBefore = await asked(facts);
	await wait(page, 120_000);
	await expect.poll(() => asked(checks)).toBe(2);
	expect(await asked(facts)).toBe(factsBefore);
	await expect(bar).not.toContainText('newer version');

	// The reader comes back: the facts are read once, and the newer version is said.
	await wait(page, 15_000);
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await expect(bar).toContainText('A newer version of observations exists');
	expect(await asked(facts)).toBe(factsBefore + 1);
});
