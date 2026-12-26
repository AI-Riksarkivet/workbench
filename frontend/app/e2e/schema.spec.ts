import type { Page } from '@playwright/test';
import { animationFrames, expect, person, signIn, test, wait } from './session';
import { EDGE } from './ports';
import { dockGroups, footer, shown, toolbar } from './panel';
import { rail } from './rail';
import type { DatasetSchema } from '../src/lib/api/datasets.api.ts';

// What a dataset is made of, as a panel of its dock: its tables as cards joined by what they name, and the same as a
// list (`#lib/dock/panels/SchemaPanel.svelte`), from the viewer's one read of their metadata (`mock-schema.ts` answers it
// from what the mock declares of each dataset).

const LETTERS = '/datasets/lake~acme%24letters';
const SURVEY = '/datasets/archive~field%24survey';
const SCHEMA_READ = /\/api\/viewer\/api\/datasets\/[^/]+\/schema(\?|$)/;
const ROWS_READ = /\/api\/viewer\/api\/datasets\/[^/]+\/tables\/[^/]+\/rows(\?|$)/;

/** The panel's own element: maximized, the dock's frame is a region of the panel's name too. */
const panel = (page: Page) => page.locator('[data-dock-panel="schema"]');
const card = (page: Page, table: string) =>
	panel(page).getByRole('article', { name: table, exact: true });
const list = (page: Page) => panel(page).getByRole('table', { name: 'Tables and their fields' });

/** Change what the viewer answers of the schema, before the page asks. */
const answering = (page: Page, change: (schema: DatasetSchema) => void) =>
	page.route(SCHEMA_READ, async (route) => {
		const response = await route.fetch();
		const schema = (await response.json()) as DatasetSchema;
		change(schema);
		await route.fulfill({ response, json: schema });
	});

test('a described dataset’s schema draws its role tables joined by what they name, and opens each one’s rows where the app can', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	// Not open by default, and offered in the sidebar.
	expect((await dockGroups(page)).flat()).not.toContain('Schema');
	await rail(page).getByRole('link', { name: 'Schema', exact: true }).click();
	await expect(page).toHaveURL(/panel=schema/);

	await expect(card(page, 'documents')).toContainText('3 rows');
	await expect(card(page, 'chunks')).toContainText('Items');
	const fields = card(page, 'chunks').getByRole('list', { name: 'Fields of chunks' });
	await expect(fields.getByRole('listitem').first()).toHaveText(
		/doc_id\s*Part of the key\s*Names documents\.doc_id.*string/,
	);
	await expect(shown(page, 'Schema')).toHaveText('32 rows');
	const describedBy = footer(page, 'Schema').getByText('Described by its pipeline');
	await expect(describedBy).toBeVisible();
	// Given just the room its line takes, a footer gives up nothing of it.
	await footer(page, 'Schema').evaluate((line) => (line.style.width = 'max-content'));
	await animationFrames(page, 3);
	await expect(describedBy).toBeVisible();
	await footer(page, 'Schema').evaluate((line) => line.style.removeProperty('width'));

	// The wire runs from the field that names to the field it names, and pointing at a card lights it.
	const wire = panel(page).locator('[data-schema-wire="chunks.doc_id>documents.doc_id"]');
	await expect(wire).toHaveCount(1);
	const ends = await wire.locator('path').nth(1).boundingBox();
	const named = await card(page, 'documents').locator('[data-schema-field="doc_id"]').boundingBox();
	const naming = await fields.locator('[data-schema-field="doc_id"]').boundingBox();
	expect(ends!.x).toBeCloseTo(named!.x + named!.width, -1);
	expect(ends!.x + ends!.width).toBeCloseTo(naming!.x, -1);
	expect(ends!.y).toBeCloseTo(named!.y + named!.height / 2, -1);
	await expect(wire).not.toHaveAttribute('data-on', 'true');
	await card(page, 'documents').hover();
	await expect(wire).toHaveAttribute('data-on', 'true');

	// The documents' rows open here, with the way back; the items' are Results.
	await card(page, 'documents').getByRole('button', { name: 'Open rows of documents' }).click();
	await expect(panel(page).getByRole('table', { name: 'Rows of documents' })).toContainText(
		'A map of the harbour',
	);
	await expect(shown(page, 'Schema')).toHaveText('1–3 of 3 rows of documents');
	await toolbar(page, 'Schema').getByRole('button', { name: 'Schema' }).click();
	const again = card(page, 'documents').getByRole('button', { name: 'Open rows of documents' });
	await expect(again).toBeFocused();
	await card(page, 'chunks').getByRole('button', { name: 'Open rows of chunks' }).click();
	await expect(page.locator('[data-dock-panel="results"]')).toBeFocused();
});

test('the list carries the same facts and is read, folded and opened with the keyboard alone', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.goto(`${LETTERS}?panel=schema&max=schema`);
	const mode = toolbar(page, 'Schema').getByRole('button', { name: 'List', exact: true });
	await expect(card(page, 'chunks')).toBeVisible();
	await mode.focus();
	await page.keyboard.press('Enter');

	await expect(mode).toHaveAttribute('aria-pressed', 'true');
	const rows = list(page).getByRole('row');
	// Its heading, and each table's heading and its fields: five of the letters' chunks, four of their
	// documents, 12 of their graph's four.
	await expect(rows).toHaveCount(28);
	await expect(rows.nth(1)).toContainText(/chunks\s*Items, Atlas points\s*4 rows · v3 · 5 fields/);
	await expect(rows.nth(2).getByRole('cell')).toHaveText([
		'string',
		'Key, Names its document',
		'documents.doc_id',
		'',
	]);

	const fold = rows.nth(1).getByRole('button', { name: 'chunks', exact: true });
	await fold.focus();
	await page.keyboard.press('Enter');
	await expect(fold).toHaveAttribute('aria-expanded', 'false');
	await expect(rows).toHaveCount(23);
	await page.keyboard.press('Tab');
	await page.keyboard.press('Tab');
	await page.keyboard.press('Tab');
	await expect(list(page).getByRole('button', { name: 'Open rows of documents' })).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(panel(page).getByRole('table', { name: 'Rows of documents' })).toBeVisible();
	// The way back is the toolbar's, and the list is as it was left.
	await toolbar(page, 'Schema').getByRole('button', { name: 'Schema' }).press('Enter');
	await expect(rows).toHaveCount(23);
});

test('a dataset nothing describes opens on its schema beside its rows: one card, suggested, with what its index and its files leave behind', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto(SURVEY);
	await expect(panel(page).getByRole('article')).toHaveCount(1);
	expect(await dockGroups(page)).toEqual([['Rows'], ['Schema']]);

	const survey = card(page, 'observations');
	await expect(survey).toContainText('Items, suggested');
	const indexes = survey.getByRole('list', { name: 'Indexes of observations' });
	await expect(indexes.getByRole('listitem')).toHaveText([
		/Full text\s*note\s*75% covered\s*1 of 4 rows is not indexed: a search reads it unindexed/,
		/Vector\s*embedding\s*all rows/,
	]);
	const files = survey.getByRole('button', { name: '3 fragments · 1 deleted row' });
	await files.hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
		'1 row of the 5 it stores is deleted (20%): past 10%, compaction rewrites the files without them.',
	);
	await expect(shown(page, 'Schema')).toHaveText('This dataset is not described yet · 4 rows');
	// The list says the same of the index, in words.
	await toolbar(page, 'Schema').getByRole('button', { name: 'List', exact: true }).click();
	await expect(list(page).getByRole('row', { name: /^note/ })).toContainText(
		'Full text, 1 of 4 rows not indexed',
	);
	await toolbar(page, 'Schema').getByRole('button', { name: 'Diagram', exact: true }).click();
	// The table that could not be read is named with why, and fails nothing.
	await expect(panel(page).getByRole('region', { name: 'Could not be read' })).toContainText(
		'drafts the catalog lists it, but holds no version of it to read',
	);

	await survey.getByRole('button', { name: 'Open rows of observations' }).click();
	await expect(page.locator('[data-dock-panel="results"]')).toBeFocused();
});

test('the tables nothing connects are listed under the diagram, those past the bound named, and a wide card folds', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await answering(page, (schema) => {
		const chunks = schema.tables[0]!;
		chunks.fields = [
			...chunks.fields,
			...Array.from({ length: 12 }, (_, i) => ({ ...chunks.fields[3]!, name: `extra_${i}` })),
		];
		schema.tables.push({
			...chunks,
			name: 'ledger',
			roles: [],
			indexes: [],
			fields: chunks.fields,
		});
		schema.unrelated = ['ledger'];
		schema.tables_cut = ['old_a', 'old_b'];
	});
	await page.goto(`${LETTERS}?panel=schema&max=schema`);

	await expect(panel(page).getByRole('article')).toHaveCount(6);
	const rest = panel(page).getByRole('region', { name: 'Not connected' });
	await expect(rest.getByRole('listitem')).toHaveText(/ledger\s*4 rows · 17 fields/);
	await expect(panel(page).getByRole('region', { name: /2 more tables/ })).toContainText(
		'old_a, old_b',
	);
	await expect(
		footer(page, 'Schema').getByRole('button', { name: '2 tables named alone' }),
	).toBeVisible();

	const fields = card(page, 'chunks').getByRole('list', { name: 'Fields of chunks' });
	await expect(fields.getByRole('listitem')).toHaveCount(12);
	await card(page, 'chunks').getByRole('button', { name: '5 more' }).click();
	await expect(fields.getByRole('listitem')).toHaveCount(17);
});

test('that nothing describes a dataset is said while its schema is read, once it could not be, and beside an open row in a small window', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(503, SCHEMA_READ, 'the test has the schema fail to be read');
	await signIn(context, person('Grace'));
	const words = 'This dataset is not described yet';
	let answer = (_status: number): void => {};
	const answered = new Promise<number>((done) => (answer = done));
	await page.route(
		SCHEMA_READ,
		async (route) => route.fulfill({ status: await answered, json: { detail: 'not now' } }),
		{ times: 1 },
	);
	await page.goto(SURVEY);
	await expect(panel(page)).toContainText('Reading the tables…');
	await expect(shown(page, 'Schema')).toHaveText(words);
	answer(503);
	await expect(panel(page)).toContainText('The schema could not be read.');
	await expect(shown(page, 'Schema')).toHaveText(words);
	await panel(page).getByRole('button', { name: 'Try again' }).click();
	await expect(shown(page, 'Schema')).toHaveText(`${words} · 4 rows`);

	await page
		.getByRole('region', { name: 'Rows' })
		.getByRole('table')
		.getByRole('row')
		.nth(1)
		.click();
	await expect.poll(() => dockGroups(page)).toEqual([['Rows'], ['Schema'], ['Row']]);
	const readable = () =>
		shown(page, 'Schema').evaluate((said, count) => {
			const range = document.createRange();
			range.setStart(said.firstChild!, 0);
			range.setEnd(said.firstChild!, count);
			return said.getBoundingClientRect().right - range.getBoundingClientRect().right;
		}, words.length);
	await expect.poll(readable, 'the room left past the words').toBeGreaterThanOrEqual(0);
	await expect(page.getByRole('region', { name: 'Status' })).not.toContainText(words);
});

test('a schema that is refused, is of a version gone or holds no table, and rows the viewer will not read, each say so in their place', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(403, SCHEMA_READ, 'the test has the viewer refuse the schema');
	consoleGuard.allowRefusal(410, SCHEMA_READ, 'the test has the versions the page names gone');
	consoleGuard.allowRefusal(400, ROWS_READ, 'the test has the viewer refuse a read past its bound');
	await signIn(context, person('Quinn'));
	const refuse = (status: number, type: string, detail: string, extra = {}) =>
		page.route(SCHEMA_READ, (route) =>
			route.fulfill({
				status,
				contentType: 'application/problem+json',
				body: JSON.stringify({ type, title: 'Refused', status, detail, ...extra }),
			}),
		);
	const open = `${LETTERS}?panel=schema&max=schema`;

	await refuse(403, 'about:blank', 'the lakehouse refused the read');
	await page.goto(open);
	await expect(panel(page)).toContainText('The schema could not be read.');
	await expect(panel(page)).toContainText('the lakehouse refused the read');
	await expect(panel(page)).not.toContainText('If it keeps failing');
	await page.unroute(SCHEMA_READ);
	await panel(page).getByRole('button', { name: 'Try again' }).click();
	await expect(card(page, 'chunks')).toBeVisible();

	// Rows past a bound are past it however often they are asked for.
	const past =
		"filtering reads 'title' whole, 1,431 MiB on disk, past the 1,024 MiB a filter may read";
	await page.route(ROWS_READ, (route) => route.fulfill({ status: 400, json: { detail: past } }));
	await card(page, 'documents').getByRole('button', { name: 'Open rows of documents' }).click();
	await expect(panel(page).getByRole('alert')).toHaveText('The rows could not be read.');
	await expect(panel(page)).toContainText(past);
	await expect(panel(page)).not.toContainText(/try again/i);

	await refuse(410, 'about:blank#version-gone', 'gone', { table: 'chunks', version: 3 });
	await page.reload();
	await expect(panel(page).getByRole('alert')).toHaveText(
		'This version is gone. Refresh reads the latest.',
	);
	await expect(panel(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
	await page.unroute(SCHEMA_READ);

	await answering(page, (schema) => Object.assign(schema, { tables: [], connections: [] }));
	await page.reload();
	await expect(panel(page)).toContainText('This dataset holds no table that can be read.');
});

test('a stamped dataset’s description is read beside its tables, each role lit where it sits, and says when the pipeline has stamped anew', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await answering(page, (schema) => {
		schema.description = {
			...schema.description,
			declared_by: 'person',
			set_by: 'dex~someone',
			set_at: '2026-12-01T09:00:00Z',
			overrides: { differs: ['search.body', 'atlas'], changed: true },
			problem:
				'its graph names ‘voyages’, which was made again since it was set, so it is left out',
		};
	});
	await page.goto(`${LETTERS}?panel=schema`);
	await toolbar(page, 'Schema').getByRole('button', { name: 'Description', exact: true }).click();

	const pane = page.getByRole('region', { name: 'Description', exact: true });
	await expect(pane).toContainText(
		'But its graph names ‘voyages’, which was made again since it was set, so it is left out.',
	);
	await expect(pane.getByTestId('overrides')).toHaveText(
		'It stands over the pipeline’s stamp, and differs in Body text and the atlas.',
	);
	await expect(pane.getByTestId('stamp-changed')).toHaveText(
		'The pipeline has stamped a new description since this one was set.',
	);
	// Pointing at a role lights the columns that play it, and dims the tables that do not.
	await pane.locator('[data-role="search.key_fields"]').hover();
	await expect(card(page, 'documents')).toHaveAttribute('data-dimmed', 'true');
	await expect(card(page, 'chunks')).not.toHaveAttribute('data-dimmed', 'true');
	// Read, a role is no control; who may change it is said in the annotator's words.
	await expect(pane.locator('[data-role]').getByRole('button')).toHaveCount(0);
	await expect(pane.getByTestId('describe-refusal')).toContainText('Only someone who may write');
});

const CHECKED = /\/api\/viewer\/api\/datasets\/[^/]+\/check(\?|$)/;

test('a check runs when it is asked for, marks each column it found at fault, and opens the rows it counted', async ({
	page,
	context,
}) => {
	const who = person('Ada');
	await signIn(context, who);
	const asked: string[] = [];
	// The page's clock is the spec's to move: it asks for newer versions two minutes on.
	await page.clock.install();
	page.on('request', (req) => CHECKED.test(req.url()) && asked.push(req.url()));
	await page.goto(`${LETTERS}?panel=schema&max=schema`);
	await expect(card(page, 'documents')).toBeVisible();
	const press = toolbar(page, 'Schema').getByRole('button', { name: 'Check', exact: true });
	await expect(press).toBeVisible();
	expect(asked).toEqual([]);

	await press.click();
	const report = page.getByRole('region', { name: 'Check', exact: true });
	await expect(report.getByTestId('check-summary')).toHaveText(
		'Faults in 2 of 3 keys and references, from part of the rows',
	);
	// It is made of the versions the page reads, and names a sample as one.
	expect(new URL(asked[0]!).searchParams.getAll('at').length).toBe(6);
	const reference = report.locator('[data-finding="doc_id → documents.doc_id"]');
	await expect(reference).toContainText('6 rows name 1 value that is not in documents');
	await expect(reference).toContainText('Counted in a sample: 13,369,344 of 40,000,000 rows');
	await expect(report.getByRole('list', { name: 'No fault found' })).toContainText(
		'chunks doc_id, chunk_id',
	);
	// Beside the columns: on the card, and in the list.
	await expect(card(page, 'documents').locator('[data-schema-field="doc_id"]')).toContainText(
		'1 row has no doc_id',
	);
	await toolbar(page, 'Schema').getByRole('button', { name: 'List', exact: true }).click();
	await expect(list(page).getByRole('columnheader', { name: 'Check' })).toBeVisible();
	await expect(list(page)).toContainText('1 key is held by more than one row, 2 rows in all');

	// A finding's rows are the table's, filtered to it, with the report still beside them.
	const rows = page.waitForRequest((req) => new URL(req.url()).searchParams.has('filter'));
	await report
		.getByRole('button', { name: /^Show the rows of documents: 1 row has no doc_id/ })
		.click();
	expect(
		new URL((await rows).url()).searchParams.getAll('filter').map((f) => JSON.parse(f)),
	).toEqual([{ column: 'doc_id', op: 'is_null' }]);
	await expect(toolbar(page, 'Schema')).toContainText('doc_id is null');
	await report.getByRole('button', { name: 'Show the rows of documents: letter-002' }).click();
	await expect(toolbar(page, 'Schema')).toContainText('doc_id is “letter-002”');
	await toolbar(page, 'Schema').getByRole('button', { name: 'Schema', exact: true }).click();

	// Once the page reads a table at another version, the report says it is of an older one, and marks nothing.
	await page.request.post(
		`${EDGE}/api/viewer/__write?${new URLSearchParams({ sub: who.sub, dataset: 'lake~acme$letters', table: 'documents', version: '9', made: '0' })}`,
	);
	await wait(page, 120_000);
	await page
		.getByRole('region', { name: 'Status' })
		.getByRole('button', { name: 'Refresh' })
		.click();
	await expect(report.getByTestId('check-outdated')).toContainText(
		'The page reads documents at another version now.',
	);
	await expect(list(page).getByRole('columnheader', { name: 'Check' })).toHaveCount(0);
});

test('a check of a plain table lists its empty keys in Rows, says why one could not run, and is stopped by its reader, as its load then says', async ({
	page,
	context,
	consoleGuard,
}) => {
	const who = person('Barbara');
	await signIn(context, who);
	await page.goto(`${SURVEY}?panel=schema`);
	let release = (): void => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(CHECKED, async (route) => {
		await held;
		await route.fallback().catch(() => undefined);
	});
	// The palette offers it too, beside what else the page does.
	await expect(card(page, 'observations')).toBeVisible();
	await page.keyboard.press('Control+k');
	await page.getByRole('option', { name: 'Check its keys and references' }).click();
	const report = page.getByRole('region', { name: 'Check', exact: true });
	await expect(report.getByRole('status')).toContainText('Reading the keys and references…');
	await report.getByRole('button', { name: 'Stop' }).click();
	await expect(report.getByRole('status')).toHaveCount(0);
	release();
	await page.unroute(CHECKED);

	consoleGuard.allowRefusal(
		503,
		CHECKED,
		'the spec has the viewer refuse a check while its slot is taken',
	);
	const refusal = {
		status: 503,
		contentType: 'application/problem+json',
		body: JSON.stringify({
			title: 'Service Unavailable',
			status: 503,
			detail: 'all 1 sort or filter build slots are busy',
		}),
	};
	await page.route(CHECKED, (route) => route.fulfill(refusal));
	await report.getByRole('button', { name: 'Check', exact: true }).click();
	await expect(report.getByRole('alert')).toContainText('build slots are busy');
	await page.unroute(CHECKED);

	await report.getByRole('button', { name: 'Check again' }).click();
	await report.getByRole('button', { name: /2 rows have no n$/ }).click();
	await expect(page.getByRole('region', { name: 'Rows' }).first()).toContainText('n is null');
	await expect(page).toHaveURL(/where=n\.is_null/);

	await rail(page).getByRole('link', { name: 'Load times', exact: true }).click();
	const loads = page.getByRole('table', { name: 'What this page loaded' });
	await expect(loads.getByText('Cancelled', { exact: true })).toBeVisible();
});

test('a pane opened beside the diagram moves no button of the toolbar from under the pointer', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.setViewportSize({ width: 1300, height: 900 });
	await page.goto(`${LETTERS}?panel=schema`);
	const tools = toolbar(page, 'Schema');
	const check = tools.getByRole('button', { name: 'Check', exact: true });
	const fit = tools.getByRole('button', { name: 'Fit', exact: true });
	await expect(check).toBeVisible();
	await expect(fit).toHaveCount(0);
	const before = await check.boundingBox();
	await check.click();
	await expect(fit).toBeVisible();
	expect((await check.boundingBox())?.x).toBe(before?.x);
});

const FACTS_READ = /\/api\/viewer\/api\/datasets\/[^/]+(\?|$)/;

test('a role whose column is gone is said once at the foot of the page and once at the role, beside the column it names, until the reader answers it again', async ({
	page,
	context,
}) => {
	// Who may describe the letters.
	await signIn(context, person('Curator'));
	const gone = 'the title, the column heading, is not in chunks';
	const left_out = { 'search.title': gone };
	const faults = {
		'search.title': { text: 'heading is not in chunks', columns: ['heading'], made_again: false },
	};
	await answering(page, (schema) => {
		schema.description = { ...schema.description, left_out, faults };
	});
	await page.route(FACTS_READ, async (route) => {
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...(await response.json()), left_out } });
	});
	// The suggestion names every role as the description does.
	await page.route('**/descriptor/suggestion*', async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as { search: { value: { title: { value: string[] } } } };
		body.search.value.title.value = ['heading'];
		await route.fulfill({ response, json: body });
	});
	await page.goto(LETTERS);

	// The rest of the description is used: its items are listed, and the bar says the part once.
	const bar = page.getByRole('region', { name: 'Status', exact: true });
	await expect(shown(page, 'Results')).toContainText('1–3 of 3 documents');
	await expect(bar).toContainText('Part of this dataset’s description could not be used');

	// With the Schema in front its footer says it, and the bar says nothing twice; why stands at the role alone.
	await rail(page).getByRole('link', { name: 'Schema', exact: true }).click();
	await expect(shown(page, 'Schema')).toContainText(
		'Part of this dataset’s description could not be used',
	);
	await expect(bar).not.toContainText('could not be used');
	const note = footer(page, 'Schema').getByRole('button', { name: 'Note', exact: true });
	await note.hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
		'The title, the column heading, is not in chunks.',
	);
	await toolbar(page, 'Schema').getByRole('button', { name: 'Description', exact: true }).click();
	const pane = page.getByRole('region', { name: 'Description', exact: true });
	// The pane says why itself, so the footer does not.
	await expect(note).toHaveCount(0);
	const title = page.locator('[data-role="search.title"]');
	await expect(title.locator('[data-lost]')).toHaveText('heading');
	await expect(title).toContainText('heading is not in chunks');
	await expect(pane.getByText('is not in chunks')).toHaveCount(1);

	// Described again, the role keeps its column and its reason until it is answered.
	await footer(page, 'Schema').getByRole('button', { name: 'Describe again' }).click();
	await expect(title.locator('[data-lost]')).toHaveText('heading');
	await expect(page.getByTestId('still-left-out')).toHaveText('One part is still left out.');
});
