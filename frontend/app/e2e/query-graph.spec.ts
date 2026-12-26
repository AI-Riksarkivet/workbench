import type { Locator, Page } from '@playwright/test';
import { graphDrawn } from './graph-drawn';
import { footer, shown, slowLoad, toolbar } from './panel';
import { popOut } from './popout';
import { EDGE } from './ports';
import { callsOf, expect, person, signIn, test } from './session';
import { newView, pickerOf, sharedLink } from './view-picker';

// A query of the open dataset's knowledge graph in Cypher, as the Query panel asks it: what may be written next is listed from
// the graph its description states, a query waits for its values, and an answer that names nodes is drawn, its rows the
// panels' one selection. The stand-in viewer runs no query (`mock-query.ts`).

const LETTERS = '/datasets/lake~acme%24letters';
const DOOR = /\/api\/datasets\/[^/]+\/query/;

const panel = (page: Page): Locator => page.locator('[data-dock-panel="query"]');
const editor = (page: Page): Locator => page.getByRole('textbox', { name: 'Cypher', exact: true });
const button = (page: Page, name: string): Locator =>
	panel(page).getByRole('button', { name, exact: true });
/** What may be written at the caret, as the editor lists it. */
const offered = (page: Page): Locator => page.getByRole('listbox', { name: 'Completions' });

/** Open the letters with the panels of `query`, the Query panel asking in Cypher. */
async function open(page: Page, query: string): Promise<void> {
	await page.goto(`${LETTERS}?${query}`);
	await button(page, 'Cypher').click();
	await expect(editor(page)).toBeVisible();
}

async function run(page: Page, text: string): Promise<void> {
	await editor(page).fill(text);
	await editor(page).press('Control+Enter');
}

test('what may be written next is listed as it is typed: a node type, a relationship, a column and a function, each written by a key; Tab never leaves a list that is only opening, Enter after a word that is whole is the new line, and none opens once the editor is left', async ({
	page,
	context,
}) => {
	await page.clock.install();
	await signIn(context, person('Ada'));
	await open(page, 'panel=query');
	await editor(page).fill('');
	await page.clock.pauseAt(Date.now() + 1000);
	const first = offered(page).getByRole('option').first();
	/** The list opens a moment after the last letter, and takes a key a moment after it opened. */
	const later = (): Promise<void> => page.clock.runFor(100);

	await page.keyboard.type('MATCH (a:En');
	await later();
	await expect(first).toHaveText(/^Entity/);
	await later();
	await page.keyboard.press('Enter');
	await page.keyboard.type(')-[r:REL');
	await later();
	await expect(first).toHaveText(/^RELATIONSHIP/);
	await later();
	await page.keyboard.press('Enter');
	await page.keyboard.type(']->(b) RETURN , a.na');
	await later();
	await expect(first).toHaveText(/^name/);
	await page.keyboard.press('Tab');
	await expect(editor(page)).toBeFocused();
	await later();
	await page.keyboard.press('Tab');
	for (const _ of ', a.name') await page.keyboard.press('ArrowLeft');
	await page.keyboard.type('cou');
	await later();
	await expect(first).toHaveText(/^count/);
	await later();
	await page.keyboard.press('Enter');
	// Its brackets are both there, before a comma too, and the second is typed all the same.
	await expect(editor(page)).toHaveText(/ RETURN count\(\), a\.name$/);
	await page.keyboard.type('b) AS n');
	await page.keyboard.press('End');
	await page.keyboard.type(' ORDER BY n');
	await later();
	await expect(offered(page).getByRole('option', { selected: true })).toHaveText('n');
	await later();
	await page.keyboard.press('Enter');
	await page.keyboard.type('UNION');
	await later();
	await expect(offered(page).getByRole('option')).toHaveText(['UNION', 'UNION ALL']);
	await later();
	await page.keyboard.press('Enter');
	// Left while a list is on its way, the editor opens none over what is used next.
	await page.keyboard.type('MA');
	await button(page, 'Run').focus();
	await later();
	await later();
	await expect(offered(page)).toHaveCount(0);
	await expect(editor(page)).toHaveText(
		'MATCH (a:Entity)-[r:RELATIONSHIP]->(b) RETURN count(b) AS n, a.name ORDER BY n\nUNION\nMA',
		{ useInnerText: true },
	);
});

test('a column pressed among the names of a narrow panel puts them away and is written as one of the node the query calls so, and the reader writes on', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await open(page, 'panel=results&panel=query');
	await editor(page).fill('MATCH (a:Entity) RETURN');
	await toolbar(page, 'Query').getByRole('button', { name: 'Names' }).click();
	const names = page.getByRole('dialog', { name: 'Nodes, relationships and columns' });
	await names.getByRole('button', { name: 'Columns of Entity', exact: true }).click();
	await names
		.getByRole('list', { name: 'Columns of Entity' })
		.getByRole('button', { name: /^name/ })
		.click();
	await expect(names).toHaveCount(0);
	await expect(editor(page)).toBeFocused();
	await page.keyboard.type(' LIMIT 2');
	await expect(editor(page)).toHaveText('MATCH (a:Entity) RETURN a.name LIMIT 2');
});

test('an example waits for its value, which is found by the graph’s own search, or typed whole, and asked beside the text, never while another name is typed and not taken; its answer is drawn, and its rows are listed and lit in the atlas', async ({
	page,
	context,
}) => {
	const who = person('Ada');
	await signIn(context, who);
	await open(page, 'panel=results&panel=query');
	await toolbar(page, 'Query').getByRole('button', { name: 'Examples' }).click();
	await page.getByRole('menuitem', { name: /^What is one Entity related to/ }).click();
	await expect(editor(page)).toHaveText(/\{name: \$name\}/);

	await button(page, 'Run').click();
	await expect(panel(page).getByRole('alert')).toHaveText('Give $name a value first.');
	const value = panel(page).getByRole('combobox', { name: 'Value of $name' });
	await expect(value).toBeFocused();
	await value.click();
	const box = page.getByRole('combobox', { name: 'Search Entity by name' });
	await box.fill('harbour m');
	// What is typed is offered as it is too, after the names found.
	await expect(page.getByRole('option')).toHaveText(['The harbour master', 'Use “harbour m”']);
	await page.keyboard.press('Enter');
	await expect(value).toHaveText('The harbour master');
	// Escape clears a name begun, and one pressed takes the value's place as it is taken. Left for Run it is no value, nor is
	// the one before it, and is offered again.
	await value.click();
	await box.fill('fleet');
	await expect(page.getByRole('option')).toHaveText(['The fleet', 'Use “fleet”']);
	await page.keyboard.press('Escape');
	await expect(value).toHaveText('The harbour master');
	await value.click();
	await expect(box).toHaveValue('');
	await expect(page.getByRole('option')).toHaveCount(0);
	await box.fill('fleet');
	await page.getByRole('option', { name: 'The fleet' }).hover();
	await page.mouse.down();
	await expect(value).toHaveText('The harbour master');
	await page.mouse.up();
	await expect(value).toHaveText('The fleet');
	await value.click();
	await box.fill('fleet');
	await button(page, 'Run').click();
	await expect(panel(page).getByRole('alert')).toHaveText('Give $name a value first.');
	await expect(value).toHaveText('Which Entity?');
	await expect(value).toBeFocused();
	await value.click();
	await expect(box).toHaveValue('');
	await expect(page.getByRole('option')).toHaveText(['Use “fleet”']);
	await box.fill('The fleet');
	await expect(page.getByRole('option')).toHaveText(['The fleet']);

	// Its answer is held until the query has run more than a second.
	let answer = (): void => {};
	await page.route(/\/query\?/, async (route) => {
		await new Promise<void>((resolve) => (answer = resolve));
		await route.continue();
	});
	// Run, pressed with a name typed whole, asks with that name.
	const asked = page.waitForRequest(DOOR);
	await button(page, 'Run').click();
	expect((await asked).postDataJSON()).toMatchObject({
		language: 'cypher',
		text: expect.stringContaining('{name: $name}'),
		parameters: { name: { type: 'text', value: 'The fleet' } },
	});
	await expect(value).toHaveText('The fleet');
	await expect(panel(page).getByTestId('query-elapsed')).toHaveText(
		/^(1\.[1-9]|([2-9]|\d\d)\.\d) s$/,
	);
	answer();
	await expect(shown(page, 'Query')).toHaveText('2 entities and 1 relationship');
	await expect(slowLoad(page, 'Query')).toBeVisible();
	await expect.poll(() => graphDrawn(page)).toMatchObject({ nodes: 2, edges: 1, still: true });
	await expect(shown(page, 'Results')).toHaveText('2 rows of the graph selection');
	const calls = await callsOf(page, who);
	expect(calls.filter(({ path }) => path.endsWith('/query'))).toHaveLength(1);

	await button(page, 'Table').click();
	await expect(panel(page).getByRole('table')).toContainText('The harbour');
	await expect(shown(page, 'Query')).toHaveText('1–1 of 1 row');

	await page.getByRole('tab', { name: 'Atlas' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 2 results lit');

	// A node of the answer is expanded as one of the Graph panel's is, and what of its neighbours is not drawn is said.
	await page.getByRole('tab', { name: 'Query' }).click();
	await button(page, 'Graph').click();
	await expect.poll(() => graphDrawn(page)).toMatchObject({ nodes: 2, still: true });
	const canvas = (await panel(page).getByTestId('graph-canvas').boundingBox())!;
	const [, fleet] = (await graphDrawn(page))!.places;
	await page.mouse.dblclick(canvas.x + fleet![0], canvas.y + fleet![1]);
	await expect(shown(page, 'Query')).toHaveText('4 entities and 6 relationships');
	await expect(
		footer(page, 'Query').getByRole('button', { name: '1 neighbour not shown' }),
	).toBeVisible();

	// Shown again with its graph drawn, the panel's own act comes before its graph's, as it did when it was first drawn.
	await page.getByRole('tab', { name: 'Atlas' }).click();
	await page.getByRole('tab', { name: 'Query' }).click();
	await expect(panel(page).getByTestId('graph-canvas')).toHaveAttribute('data-ready', 'true');
	await page.keyboard.press('Control+k');
	const palette = page.getByRole('dialog', { name: 'Go to' });
	// Until it has the focus, a key is the dock's.
	await expect(palette.getByRole('combobox')).toBeFocused();
	const does = palette.getByRole('option');
	const acts = does.filter({ hasText: /the query’s rows as CSV|the answer’s graph/ });
	await expect(acts.filter({ hasText: 'Go back a step' })).toBeVisible();
	await expect(acts.first()).toContainText('Download the query’s rows as CSV');

	// Its rows cleared from the results, the node they were listed for is let go of in the answer's graph.
	const grows = does.filter({ hasText: /^\s*(Add|Take away) the neighbours/ });
	await expect(grows).toContainText('The fleet');
	await page.keyboard.press('Escape');
	await expect(palette).toHaveCount(0);
	await toolbar(page, 'Results').getByRole('button', { name: 'Clear the graph selection' }).click();
	await page.keyboard.press('Control+k');
	await expect(grows).toContainText('nothing in the answer’s graph is selected');
	await page.keyboard.press('Escape');
	await expect(palette).toHaveCount(0);

	// The step before the clearing lists them again, and forward from it they are cleared as they were left.
	const listed = toolbar(page, 'Results').getByRole('button', {
		name: 'Clear the graph selection',
	});
	await expect(listed).toHaveCount(0);
	const steps = panel(page).getByRole('group', { name: 'Steps on the answer’s graph' });
	await steps.getByRole('button', { name: /^Back/ }).click();
	await expect(listed).toBeVisible();
	await steps.getByRole('button', { name: /^Forward/ }).click();
	await expect(listed).toHaveCount(0);
});

/** Write `table` of the letters again at `version`, for `who`'s reads alone. */
async function write(page: Page, who: { sub: string }, table: string, version: number) {
	const again = { sub: who.sub, dataset: 'lake~acme$letters', table, version: `${version}` };
	await page.request.post(`${EDGE}/api/viewer/__write?${new URLSearchParams(again)}`);
}

test('the rows of an answer drawn are listed for as long as it is, and offered only where they are not seen: a query of the tables leaves them, and the dataset read again takes them with it; the footer says what is drawn that the query did not return', async ({
	page,
	context,
}) => {
	const who = person('Ada');
	await signIn(context, who);
	await open(page, 'panel=query');
	const note = footer(page, 'Query').getByRole('button', { name: 'Note' });
	await run(page, 'MATCH (a:Entity)-[r:MENTIONS]->(p:Chunk) RETURN a, r, p');
	await note.hover();
	await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(
		/Every relationship among these nodes is drawn, as the query returns none between them\..*The 2 passages it names are not drawn/,
	);
	await run(page, 'MATCH (a:Entity)-[r:RELATIONSHIP]->(b) RETURN a, r, b');
	await expect(shown(page, 'Query')).toHaveText('5 entities and 6 relationships');
	await expect(note).toHaveCount(0);
	const list = footer(page, 'Query').getByRole('button', { name: 'List the answer’s rows' });
	const chip = toolbar(page, 'Results').getByText('Graph: the query’s answer');
	await expect(chip).toBeVisible();
	await expect(list).toHaveCount(0);
	// Maximized, the panel lists them beside the graph, once they are asked for.
	await page.getByRole('button', { name: 'Maximize Query' }).click();
	await list.press('Enter');
	await expect(panel(page)).toBeFocused();
	await expect(panel(page).getByRole('region', { name: 'The query’s answer' })).toBeVisible();
	await expect(list).toHaveCount(0);
	await page.getByRole('button', { name: 'Restore', exact: true }).click();

	await button(page, 'SQL').click();
	await button(page, 'Run').click();
	await expect(shown(page, 'Query')).toHaveText('1–3 of 3 rows');
	await expect(chip).toBeVisible();
	await button(page, 'Cypher').click();
	await expect(shown(page, 'Query')).toHaveText('5 entities and 6 relationships');

	await write(page, who, 'documents', 9);
	const bar = page.getByRole('region', { name: 'Status' });
	await bar.getByRole('button', { name: /^Tables and versions/ }).click();
	await page.getByRole('button', { name: 'Check for newer versions' }).click();
	await page.keyboard.press('Escape');
	await bar.getByRole('button', { name: 'Refresh' }).click();
	await expect(panel(page)).toContainText('The dataset was read again');
	await expect(chip).toHaveCount(0);
	await expect(shown(page, 'Results')).toHaveText(/documents$/);
});

test('an answer drawn beside the Graph panel is a graph of its own: the palette offers what each can do, the sheet names their keys once, and a node of the one is opened in the other, its rows listed until the answer’s are asked for', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await open(page, 'panel=results&panel=query');
	const window = await popOut(page, 'Query');
	await page.getByRole('tab', { name: 'Graph' }).click();
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 6 relationships');
	await run(window, 'MATCH (a:Entity)-[r:RELATIONSHIP]->(b) RETURN a, r, b');
	await expect(shown(window, 'Query')).toHaveText('5 entities and 6 relationships');

	await page.bringToFront();
	await page.keyboard.press('Control+k');
	const palette = page.getByRole('dialog', { name: 'Go to' });
	await expect(palette.getByRole('combobox')).toBeFocused();
	for (const graph of ['the graph', 'the answer’s graph'])
		await expect(
			palette.getByRole('option', { name: `Go back a step on ${graph} ` }),
		).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(palette).toHaveCount(0);
	await page.keyboard.press('?');
	const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
	await expect(sheet.getByRole('region', { name: 'The Graph', exact: true })).toHaveCount(1);
	// Escape is the dock's until the sheet has the focus: there it lets go of the tabs.
	await expect(sheet.getByRole('searchbox')).toBeFocused();
	await page.keyboard.press('Escape');

	const answer = window.getByRole('listbox', { name: 'Nodes of the answer’s graph' });
	await answer.focus();
	await answer.press('Home');
	await expect(answer.getByRole('option')).toHaveText(/^The harbour\b/);
	await answer.press('m');
	await window.getByRole('menuitem', { name: 'Open in the Graph panel' }).click();
	await expect(page.getByRole('heading', { name: 'The harbour' })).toBeVisible();
	await expect(toolbar(page, 'Results').getByText('Graph: The harbour')).toBeVisible();
	await expect(shown(window, 'Query')).toHaveText('5 entities and 6 relationships');

	const list = footer(window, 'Query').getByRole('button', { name: 'List the answer’s rows' });
	const chip = toolbar(page, 'Results').getByText('Graph: the query’s answer');
	await list.click();
	await expect(chip).toBeVisible();
	await expect(list).toHaveCount(0);
	await page.getByRole('button', { name: 'Close Results' }).click();
	await list.press('Enter');
	await expect(page.locator('[data-dock-panel="results"]')).toBeFocused();
	await expect(chip).toBeVisible();
});

test('a query saved by name in a view goes with a link made after: whoever opens it finds it written and listed, runs it as themselves and has it in a view of their own; one saved since is not in it, which is said, and one taken out comes back by Undo where it stood', async ({
	page,
	context,
	browser,
}) => {
	const written = 'MATCH (a:Entity)-[r:RELATIONSHIP]->(b) RETURN a, r, b LIMIT $most';
	/** The queries the views hold, from the panel's toolbar. */
	const saved = async (on: Page): Promise<Locator> => {
		await button(on, 'Saved').click();
		return on.getByRole('dialog', { name: 'Queries saved in this dataset’s views' });
	};
	const value = (on: Page): Locator => panel(on).getByRole('textbox', { name: 'Value of $most' });

	await signIn(context, person('Ada'));
	await open(page, 'panel=query');
	await editor(page).fill(written);
	await value(page).fill('5');
	const mine = await saved(page);
	const name = mine.getByRole('textbox', { name: 'Name of the query' });
	const said = mine.getByRole('status');
	// A name that is missing is asked for, in its own field.
	await mine.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(said).toHaveText('Give the query a name first.');
	await expect(name).toBeFocused();
	await page.keyboard.type('Who knows whom');
	await page.keyboard.press('Enter');
	await expect(said).toHaveText('Give the new view a name first.');
	await expect(mine.getByRole('textbox', { name: 'Name of the new view' })).toBeFocused();
	await page.keyboard.type('People');
	await page.keyboard.press('Enter');
	await expect(said).toHaveText('Saved in People.');
	await expect(name).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(pickerOf(page)).toHaveAccessibleName('View: People');
	const link = await sharedLink(page, 'People');

	await saved(page);
	await name.fill('The same again');
	await name.press('Enter');
	await expect(said).toHaveText(
		'Saved in People. A link made before does not hold it: share the view again.',
	);
	const held = mine.getByRole('list', { name: 'People' }).getByRole('listitem');
	await expect(held).toHaveText([/^\s*The same again/, /^\s*Who knows whom/]);
	await mine.getByRole('button', { name: 'Take out Who knows whom' }).click();
	await expect(said).toHaveText('Who knows whom was taken out of People.');
	await expect(held).toHaveCount(1);
	await mine.getByRole('button', { name: 'Undo' }).click();
	await expect(held).toHaveText([/^\s*The same again/, /^\s*Who knows whom/]);

	const theirs = await browser.newContext();
	await signIn(theirs, person('Ida'));
	const reader = await theirs.newPage();
	await reader.goto(link);
	await expect(editor(reader)).toHaveText(written);
	await expect(value(reader)).toHaveValue('5');
	const asked = reader.waitForRequest(DOOR);
	await button(reader, 'Run').click();
	expect((await asked).postDataJSON()).toMatchObject({
		text: written,
		parameters: { most: { type: 'integer', value: '5' } },
	});

	// The view is another person's: what it holds is theirs to run, and to keep in a view of their own.
	const shared = await saved(reader);
	await expect(shared.getByRole('list', { name: 'People' }).getByRole('listitem')).toHaveText([
		/^\s*Who knows whom/,
	]);
	await expect(shared.getByRole('button', { name: /^Take out/ })).toHaveCount(0);
	await reader.keyboard.press('Escape');
	await newView(reader, 'My people');
	const own = await saved(reader);
	await expect(own.getByRole('list')).toHaveAccessibleName('My people');
	await expect(own.getByRole('button', { name: 'Take out Who knows whom' })).toBeVisible();
	await reader.keyboard.press('Escape');

	// What the reader has written themselves, no view takes the place of.
	await editor(reader).fill('MATCH (a) RETURN count(a)');
	await pickerOf(reader).click();
	await reader.getByRole('menuitemradio', { name: 'My people' }).click();
	await expect(pickerOf(reader)).toHaveAccessibleName('View: My people');
	await expect(editor(reader)).toHaveText('MATCH (a) RETURN count(a)');
	await theirs.close();
});
