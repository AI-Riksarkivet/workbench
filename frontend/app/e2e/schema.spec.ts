import type { Page } from '@playwright/test';
import { expect, person, signIn, test } from './session';
import { READ_TIME, dockGroups, footer, shown, toolbar } from './panel';
import { rail } from './rail';
import type { DatasetSchema } from '../src/lib/api/datasets.api.ts';

// What a dataset is made of, as a panel of its dock: its tables as cards joined by what they name, and the same as a
// list (`#lib/dock/panels/SchemaPanel.svelte`), from the viewer's one read of their metadata (`mock-schema.ts` answers it
// from what the mock declares of each dataset).

const LETTERS = '/datasets/lake~acme%24letters';
const SURVEY = '/datasets/archive~field%24survey';
const SCHEMA_READ = /\/api\/viewer\/api\/datasets\/[^/]+\/schema(\?|$)/;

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
	await expect(shown(page, 'Schema')).toHaveText('2 tables · 7 rows');
	await expect(footer(page, 'Schema')).toContainText('Described by its pipeline');
	await expect(footer(page, 'Schema').getByText(READ_TIME)).toBeVisible();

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
	// Its heading, and each of the two tables' heading and four fields.
	await expect(rows).toHaveCount(11);
	await expect(rows.nth(1)).toContainText(/chunks\s*Items, Atlas points\s*4 rows · v3 · 4 fields/);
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
	await expect(rows).toHaveCount(7);
	await page.keyboard.press('Tab');
	await page.keyboard.press('Tab');
	await page.keyboard.press('Tab');
	await expect(list(page).getByRole('button', { name: 'Open rows of documents' })).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(panel(page).getByRole('table', { name: 'Rows of documents' })).toBeVisible();
	// The way back is the toolbar's, and the list is as it was left.
	await toolbar(page, 'Schema').getByRole('button', { name: 'Schema' }).press('Enter');
	await expect(rows).toHaveCount(7);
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
		'1 row of the 5 it stores is deleted (20%): past a tenth, compaction rewrites the files without them.',
	);
	await expect(shown(page, 'Schema')).toHaveText('1 table · 4 rows');
	await expect(footer(page, 'Schema')).toContainText('Suggested: not described');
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

	await expect(panel(page).getByRole('article')).toHaveCount(2);
	const rest = panel(page).getByRole('region', { name: 'Not connected' });
	await expect(rest.getByRole('listitem')).toHaveText(/ledger\s*4 rows · 16 fields/);
	await expect(panel(page).getByRole('region', { name: /2 more tables/ })).toContainText(
		'old_a, old_b',
	);
	await expect(
		footer(page, 'Schema').getByRole('button', { name: '2 tables named alone' }),
	).toBeVisible();

	const fields = card(page, 'chunks').getByRole('list', { name: 'Fields of chunks' });
	await expect(fields.getByRole('listitem')).toHaveCount(12);
	await card(page, 'chunks').getByRole('button', { name: '4 more' }).click();
	await expect(fields.getByRole('listitem')).toHaveCount(16);
});

test('a schema that is refused, fails, is of a version gone or holds no table says so in its place', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(403, SCHEMA_READ, 'the test has the viewer refuse the schema');
	consoleGuard.allowRefusal(410, SCHEMA_READ, 'the test has the versions the page names gone');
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
	await page.unroute(SCHEMA_READ);
	await panel(page).getByRole('button', { name: 'Try again' }).click();
	await expect(card(page, 'chunks')).toBeVisible();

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
		};
	});
	await page.goto(`${LETTERS}?panel=schema`);
	await toolbar(page, 'Schema').getByRole('button', { name: 'Description', exact: true }).click();

	const pane = page.getByRole('region', { name: 'Description', exact: true });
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
	await expect(pane.getByTestId('describe-refusal')).toContainText('only someone who may write');
});
