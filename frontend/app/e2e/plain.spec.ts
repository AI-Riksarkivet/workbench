import type { Locator, Page } from '@playwright/test';
import { expect, test, callsOf, person, signIn } from './session';
import { storeReading } from './readings';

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
	const survey = archive.getByRole('link', { name: /field\$survey/ });
	await expect(survey).toContainText('table');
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
	await why(/acme\$gold/, '1 table', 'the catalog lists it, but holds no version of it to read');
	await why(/acme\$silver/, '2 tables', 'the catalog lists it, but holds no version of it to read');
	await why(
		/acme\$locked/,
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
	await lake.getByRole('link', { name: /acme\$locked/ }).hover();
	const preloaded = page.waitForRequest((req) =>
		req.url().endsWith('/api/datasets/lake~acme%24letters'),
	);
	await lake.getByRole('link', { name: /acme\$letters/ }).hover();
	await preloaded;
	const pages = (await callsOf(page, who)).map((c) => c.path);
	expect(pages).not.toContain('/api/datasets/lake~acme%24locked');
});

test('a plain table pages, sorts, searches and ranks its rows, and opens one in full', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	await page.goto('/datasets/archive~field%24survey');

	const rows = page.getByRole('region', { name: 'Rows' });
	const table = rows.getByRole('table');
	await expect(table.getByRole('row')).toHaveCount(5);
	await expect(rows.getByRole('status').last()).toHaveText('1–4 of 4 rows');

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

	await table.getByRole('row', { name: /salt in the harbour/ }).click();
	const row = page.getByRole('region', { name: /observations · row 0/ });
	await expect(row).toContainText('salt in the harbour');
	await row.getByRole('button', { name: 'Similar rows' }).click();
	await expect(rows.getByRole('status').last()).toHaveText('1–3 of 3 nearest rows');

	const calls = (await callsOf(page, who)).filter((c) => c.path.includes('/rows'));
	expect(calls.map((c) => new URLSearchParams(c.query ?? '').toString())).toEqual(
		expect.arrayContaining([
			'offset=0&limit=50&sort=n&order=desc',
			'offset=0&limit=50&q=salt',
			'offset=0&limit=50&near=0',
		]),
	);
});

test('the Rows and the Row panels showing one page of a table hold one copy of it in the page’s store, and a revalidated read of it decodes nothing again', async ({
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
	await expect(page.getByRole('region', { name: /observations · row 0/ })).toContainText(
		'salt in the harbour',
	);
	// Both panels read the page of rows (the Row panel takes its columns' kinds from it): one entry, held by both.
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

	// The dock opens the rows and the row alone; every view its columns could feed is offered to set up.
	await expect(page.getByRole('tab')).toHaveCount(2);
	await page.getByRole('button', { name: 'Open a panel' }).first().click();
	for (const view of ['Atlas', 'Graph', 'Tree']) {
		await expect(page.getByRole('menuitem', { name: new RegExp(`^${view}`) })).toHaveText(
			`${view} Set up…`,
		);
	}
	await page.keyboard.press('Escape');
	await expect(page.getByRole('menu')).toHaveCount(0);
	await page.getByRole('table').getByRole('row').nth(1).click();
	const send = page.getByRole('button', { name: 'Send to a project' });
	await expect(send).toHaveAccessibleDescription("source 'archive' is not marked annotatable");
	await send.focus();
	await expect(page.getByRole('status').filter({ hasText: /^Send to a project — / })).toHaveText(
		"Send to a project — source 'archive' is not marked annotatable",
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

/** The dock's menu, which opens the panels and the dataset's description. */
async function datasetMenu(page: Page): Promise<Locator> {
	await page.getByRole('button', { name: 'Open a panel' }).first().click();
	return page.getByRole('menu');
}

/** Answer what the films ask: the chunks are the items, keyed by document and chunk, a document is called by its
 *  `namn`, and the score column is a model's confidence, named with its model. */
async function answerFilms(dialog: Locator): Promise<void> {
	const asked = dialog.getByRole('region', { name: 'Asked: choose these' });
	await asked
		.getByRole('group', { name: 'A document’s title' })
		.getByRole('checkbox', { name: 'namn' })
		.click();
	await asked
		.getByRole('group', { name: /The table whose rows are the items/ })
		.getByText('chunks', { exact: true })
		.click();
	const key = asked.getByRole('group', { name: /A row’s key/ });
	await key.getByRole('checkbox', { name: 'doc_id' }).click();
	await key.getByRole('checkbox', { name: 'chunk_id' }).click();
	await asked
		.getByRole('group', { name: /A model’s confidence/ })
		.getByText('chunks.score', { exact: true })
		.click();
	await asked.getByLabel(/Model behind chunks\.score/).fill('scorer-2');
}

test('a candidate naming a table the reader may not write is shown unavailable, and the save leaves it out', async ({
	page,
	context,
}) => {
	await signIn(context, person('Partial'));
	await page.goto(FILMS);
	const menu = await datasetMenu(page);
	await menu.getByRole('menuitem', { name: 'Describe this dataset' }).click();
	const dialog = page.getByRole('dialog', { name: 'Describe this dataset' });

	const rows = dialog.getByRole('list', {
		name: 'The table whose rows are the items: not available to you',
	});
	await expect(rows.getByRole('listitem')).toHaveText(
		'chunk_frames · You may not write chunk_frames, which it would name.',
	);
	await expect(
		dialog.getByRole('list', { name: 'Frames: not available to you' }).getByRole('listitem'),
	).toHaveText('chunk_frames.frame_blob · You may not write chunk_frames, which it would name.');
	await answerFilms(dialog);
	await dialog.getByRole('button', { name: 'Save description' }).click();

	await expect(dialog).toBeHidden();
	await expect(page.getByTestId('describe-bar')).toContainText('Described by Partial');
});

test('a description naming a table that no longer exists is offered to be described again or cleared', async ({
	page,
	context,
}) => {
	await signIn(context, person('Heir'));
	await page.goto(FILMS);

	const bar = page.getByTestId('describe-bar');
	await expect(bar).toContainText(
		'The description Ada set names a table that no longer exists, so it applies to nobody',
	);
	await expect(bar.getByRole('button', { name: 'Describe again' })).toBeVisible();
	page.once('dialog', (confirm) => void confirm.accept());
	await bar.getByRole('button', { name: 'Clear', exact: true }).click();

	await expect(bar.getByRole('button', { name: 'Describe this dataset' })).toBeVisible();
	await expect(bar).not.toContainText('no longer exists');
});

/** A problem body as the annotator's door answers it (`workbench.exceptions._problem`). */
const problemBody = (status: number, title: string, type: string, detail: string, extra = {}) =>
	JSON.stringify({ type: `about:blank#${type}`, title, status, detail, ...extra });

test('a writer describes a plain dataset by answering what is asked, and it is explored as media', async ({
	page,
	context,
}) => {
	const who = person('Olga');
	await signIn(context, who);
	await page.goto(FILMS);

	const bar = page.getByTestId('describe-bar');
	await expect(bar).toContainText('Shown as a table.');
	const menu = await datasetMenu(page);
	// Undescribed, its rows have no identity a task can name: Send says so.
	const send = menu.getByRole('menuitem', { name: 'Send to a project' });
	await expect(send).toHaveAttribute('aria-disabled', 'true');
	await expect(send).toHaveAccessibleDescription(/describe it first/);
	await menu.getByRole('menuitem', { name: 'Describe this dataset' }).click();

	const dialog = page.getByRole('dialog', { name: 'Describe this dataset' });
	const save = dialog.getByRole('button', { name: 'Save description' });
	await expect(save).toBeDisabled();
	// A title is required where a column could be one, as the door refuses a description naming none.
	await expect(save).toHaveAccessibleDescription(
		'2 required choices left: The table whose rows are the items, A title (namn could be one)',
	);
	// Suggested: filled in, with why; read from the tables: closed until opened, never asked.
	const suggested = dialog.getByRole('region', { name: /^Suggested/ });
	await expect(
		suggested.getByRole('group', { name: 'Kind of media' }).getByRole('radio', { name: 'video' }),
	).toBeChecked();
	await expect(suggested).toContainText(
		'The media types read from a sample of the rows name this kind.',
	);
	// The films' frame rate, the one pair of int32 columns named as a time base, filled in for the person to confirm.
	await expect(
		suggested
			.getByRole('group', { name: 'Frame or sample rate' })
			.getByRole('radio', { name: 'frame_num / frame_den' }),
	).toBeChecked();
	const stated = dialog.locator('details');
	await expect(stated).not.toHaveAttribute('open');
	await stated.locator('summary').click();
	await expect(stated).toContainText('chunks.text_embedding');
	await expect(stated).toContainText('2 numbers, compared by cosine, embedding text');

	await answerFilms(dialog);
	// The row table chosen swaps in its own roles: its full-text index stated, its span and its indexed filter columns
	// suggested.
	await expect(
		suggested
			.getByRole('group', { name: 'Filter columns' })
			.getByRole('checkbox', { name: 'doc_topic' }),
	).toBeChecked();
	await expect(
		suggested
			.getByRole('group', { name: 'Start and end' })
			.getByRole('radio', { name: 'start – end' }),
	).toBeChecked();
	await expect(save).toHaveAccessibleDescription('Every required choice is answered.');
	await save.click();

	await expect(dialog).toBeHidden();
	// The page is the media view now, without a reload: the plain table's rows are gone.
	await expect(page.getByRole('region', { name: 'Rows' })).toHaveCount(0);
	await expect(page.getByRole('searchbox', { name: /this dataset/ })).toBeVisible();
	await expect(bar).toContainText(`Described by ${who.name}`);
	await expect(bar.getByRole('button', { name: 'Edit description' })).toBeVisible();
	// Described, it may be sent: Send now waits only for something to be listed.
	const after = await datasetMenu(page);
	await expect(
		after.getByRole('menuitem', { name: 'Send to a project' }),
	).toHaveAccessibleDescription(
		'Search, or select a region of the atlas, then send what is listed to a project.',
	);
	await page.keyboard.press('Escape');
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
	await page.getByRole('button', { name: 'Describe this dataset' }).click();
	const dialog = page.getByRole('dialog', { name: 'Describe this dataset' });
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

	const key = dialog.getByRole('group', { name: /A row’s key/ });
	await expect(key.getByRole('alert')).toHaveText(
		'search.key_fields: chunk_id not among its candidates',
	);
	await expect(key).toHaveAccessibleDescription(
		'search.key_fields: chunk_id not among its candidates',
	);
	await expect(key.getByRole('checkbox', { name: 'chunk_id' })).toBeChecked();

	await save.click();
	await expect(dialog.getByTestId('describe-refused')).toContainText(
		'This description could not be saved: the dataset’s description changed while you were editing, or one you cannot see is in place.',
	);
	await expect(key.getByRole('checkbox', { name: 'chunk_id' })).toBeChecked();
	await expect(dialog.getByLabel(/Model behind chunks\.score/)).toHaveValue('scorer-2');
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
		'you may read chunk_frames, chunks, documents but not write it, and only someone who may write every table a descriptor names may set it';
	const bar = page.getByTestId('describe-bar');
	await expect(bar.getByTestId('describe-refusal')).toHaveText(why);
	await expect(bar.getByRole('button', { name: 'Describe this dataset' })).toHaveCount(0);
	const menu = await datasetMenu(page);
	const row = menu.getByRole('menuitem', { name: 'Describe this dataset' });
	await expect(row).toHaveAttribute('aria-disabled', 'true');
	await expect(row).toHaveAccessibleDescription(why);
});

test('a person’s description is edited from its answers, the page follows it at once, and it is cleared back to a plain table', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto(FILMS);
	await page.getByRole('button', { name: 'Describe this dataset' }).click();
	const dialog = page.getByRole('dialog', { name: 'Describe this dataset' });
	await answerFilms(dialog);
	await dialog.getByRole('button', { name: 'Save description' }).click();
	await expect(dialog).toBeHidden();
	// The chunks are the items, and the films' atlas is over the chunks: the Atlas is fed.
	const atlas = async (): Promise<Locator> =>
		(await datasetMenu(page)).getByRole('menuitem', { name: /^Atlas/ });
	await expect(await atlas()).not.toHaveAttribute('aria-disabled', 'true');
	await page.keyboard.press('Escape');

	const bar = page.getByTestId('describe-bar');
	await bar.getByRole('button', { name: 'Edit description' }).click();
	const key = dialog.getByRole('group', { name: /A row’s key/ });
	await expect(key.getByRole('checkbox', { name: 'chunk_id' })).toBeChecked();
	await expect(dialog.getByLabel(/Model behind chunks\.score/)).toHaveValue('scorer-2');
	// The frames become the items: no atlas is over them, so the page's own gate closes the Atlas, with no reload.
	await dialog
		.getByRole('group', { name: /The table whose rows are the items/ })
		.getByText('chunk_frames', { exact: true })
		.click();
	await key.getByRole('checkbox', { name: 'doc_id' }).click();
	await key.getByRole('checkbox', { name: 'chunk_id' }).click();
	await dialog.getByRole('button', { name: 'Save description' }).click();
	await expect(dialog).toBeHidden();
	const closed = await atlas();
	await expect(closed).toHaveAttribute('aria-disabled', 'true');
	await expect(closed).toHaveAccessibleDescription(
		'this dataset declares no atlas projection for the table in view',
	);
	await page.keyboard.press('Escape');

	page.once('dialog', (confirm) => void confirm.accept());
	await bar.getByRole('button', { name: 'Clear description' }).click();
	await expect(bar).toContainText('Shown as a table.');
	await expect(page.getByRole('region', { name: 'Rows' })).toBeVisible();
});

test('a dataset its pipeline describes shows its description read-only', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.goto('/datasets/lake~acme%24letters');
	await expect(page.getByTestId('describe-bar')).toHaveCount(0);
	const menu = await datasetMenu(page);
	await menu.getByRole('menuitem', { name: 'Description' }).click();

	const dialog = page.getByRole('dialog', { name: 'How this dataset is described' });
	await expect(dialog).toContainText('The pipeline that wrote lake~acme$letters describes it');
	await expect(dialog.getByRole('button', { name: 'Save description' })).toHaveCount(0);
	await expect(dialog.locator('details')).toHaveAttribute('open');
	await expect(dialog).toContainText('chunks');
	await expect(dialog).toContainText('Its description states it.');
});
