import type { Locator, Page } from '@playwright/test';
import { graphDrawn } from './graph-drawn';
import { footer, openMore, shown, toolbar } from './panel';
import { EDGE } from './ports';
import { expect, person, signIn, test } from './session';
import type { MockIdentity } from './mock-oidc';

// The steps a reader takes on a graph drawn, on Chromium's software adapter: a node expanded in place, the graph narrowed
// to one, the paths between two, undo; by the pointer and by the keyboard, whose nodes are the options of a listbox.

const nodes = (page: Page) => page.getByRole('listbox', { name: 'Nodes of the graph' });
const active = (page: Page) => nodes(page).getByRole('option');

/** Open the letters' graph and wait until it takes the pointer. */
async function open(page: Page, query: string): Promise<void> {
	await page.goto(`/datasets/lake~acme%24letters?${query}`);
	await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-ready', 'true');
	await expect.poll(async () => (await graphDrawn(page))?.nodes).toBe(6);
}

/** Where the `i`th node is drawn, in the page. */
async function placeOf(page: Page, i: number): Promise<[number, number]> {
	const box = (await page.getByTestId('graph-canvas').boundingBox())!;
	const [x, y] = (await graphDrawn(page))!.places[i]!;
	return [box.x + x, box.y + y];
}

/** The counts of the buttons of a legend, summed. */
const summed = async (legend: Locator): Promise<number> =>
	(await legend.getByRole('button', { name: /\d$|points?$/ }).allTextContents()).reduce(
		(n, text) => n + Number(/([\d,]+)\s*$/.exec(text)?.[1]?.replace(',', '') ?? 0),
		0,
	);

/** Have one door of the viewer answer `who` another way. */
async function fault(page: Page, who: MockIdentity, path: string, kind: string): Promise<void> {
	const params = new URLSearchParams({ sub: who.sub, path, kind });
	await page.request.post(`${EDGE}/api/viewer/__fault?${params}`);
}

/** Ask for the paths from one entity to another, both found by the search. */
async function findPaths(page: Page, from: string, to: string): Promise<void> {
	const search = page.getByRole('combobox', { name: 'Search entities' });
	await search.fill(from);
	await page.getByRole('option', { name: new RegExp(`^${from}\\b`) }).click();
	await page.getByRole('button', { name: 'Paths from here…' }).click();
	await search.fill(to);
	await page.getByRole('option', { name: new RegExp(`^${to}\\b`) }).click();
}

test('a double click adds an entity’s neighbours in place, which the legend counts, and says how many more it has, another takes them away, and each step is undone and done again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	// The fleet, the fourth entity: three neighbours of its are not drawn, and an expansion here adds two at most.
	const [x, y] = await placeOf(page, 3);
	await page.mouse.dblclick(x, y);
	const said = page.getByText(
		'2 neighbours added around The fleet, the heaviest; 1 more not shown',
	);
	await expect(said).toBeVisible();
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 6 relationships');
	await expect.poll(async () => (await graphDrawn(page))?.nodes).toBe(8);
	// The legend's counts are the footer's entities.
	const legend = page.getByRole('group', { name: 'Types shown' });
	await expect.poll(() => summed(legend)).toBe(8);

	const undo = toolbar(page, 'Graph').getByRole('button', { name: 'Undo' });
	await undo.click();
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 4 relationships');
	await expect(undo).toBeDisabled();
	await toolbar(page, 'Graph').getByRole('button', { name: 'Redo' }).click();
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 6 relationships');

	// The camera may have eased to hold the new ones.
	const [again, down] = await placeOf(page, 3);
	await page.mouse.dblclick(again, down);
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 4 relationships');
	await expect(said).toBeHidden();
});

test('the keyboard walks the graph node by node, expands one, shows its neighbours alone and the whole again, and undoes', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	await nodes(page).focus();
	// It starts on the best connected, and an arrow goes to the nearest node that way.
	await expect(active(page)).toHaveText('The harbour, Place, joined to 3 nodes here');
	const { places } = (await graphDrawn(page))!;
	const [dx, dy] = [places[3]![0] - places[1]![0], places[3]![1] - places[1]![1]];
	const across = Math.abs(dx) > Math.abs(dy);
	await page.keyboard.press(
		across ? (dx > 0 ? 'ArrowRight' : 'ArrowLeft') : dy > 0 ? 'ArrowDown' : 'ArrowUp',
	);
	await expect(active(page)).toHaveText('The fleet, Organisation, joined to 1 node here');

	await page.keyboard.press('e');
	await expect(active(page)).toHaveText(
		'The fleet, Organisation, joined to 3 nodes here, expanded, 1 more not shown',
	);
	await page.keyboard.press('n');
	await expect(page.getByText('Only The fleet and its 3 neighbours')).toBeVisible();
	await expect(shown(page, 'Graph')).toHaveText('4 entities and 3 relationships');
	await page.getByRole('button', { name: 'Show all' }).click();
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 6 relationships');

	await nodes(page).focus();
	await page.keyboard.press('m');
	const menu = page.getByRole('menu', { name: 'Acts on The fleet' });
	await menu.getByRole('menuitem', { name: 'Collapse' }).click();
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 4 relationships');
	await expect(nodes(page)).toBeFocused();
	await page.keyboard.press('Control+z');
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 6 relationships');
	await page.keyboard.press('Control+Shift+z');
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 4 relationships');
});

test('the zoom buttons over the graph answer the keyboard as buttons, not as the graph', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	await page.getByRole('button', { name: 'Zoom in' }).focus();
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('zoom-level')).toHaveText('150%');
	await expect(page.getByRole('complementary')).toHaveCount(0);
});

test('the rows of what an expansion added are listed, lit in the atlas opened after them, and sent to a project', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	const [x, y] = await placeOf(page, 3);
	await page.mouse.dblclick(x, y);
	await page.getByRole('button', { name: 'List rows' }).click();
	const results = page.getByRole('list', { name: 'Search results' });
	await expect(results.getByRole('listitem')).toHaveCount(2);
	await expect(shown(page, 'Results')).toHaveText('2 rows of the graph selection');
	await footer(page, 'Results').getByRole('button', { name: 'Send 2 items to a project' }).click();
	const send = page.getByTestId('send-to-project');
	await expect(send).toContainText('From the graph selection');
	await page.keyboard.press('Escape');
	await expect(send).toBeHidden();

	await page.getByRole('tab', { name: /^Atlas/ }).click();
	await toolbar(page, 'Atlas').getByRole('button', { name: 'Legend' }).click();
	// The legend's counts are the points lit, as the footer says.
	const legend = page.getByRole('region', { name: 'Legend' });
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 2 results lit');
	await expect.poll(() => summed(legend)).toBe(2);
	await toolbar(page, 'Results').getByRole('button', { name: 'Clear the graph selection' }).click();
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	await expect.poll(() => summed(legend)).toBe(60);
	await legend.getByRole('button', { name: /^Select cluster #0, / }).click();
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 20 selected');
	await expect.poll(() => summed(legend)).toBe(20);
});

test('a selection whose rows were not all found says so beside its count, with why', async ({
	page,
	context,
}) => {
	const who = person('Barbara');
	await signIn(context, who);
	await open(page, 'panel=results&panel=graph');
	await fault(page, who, '/api/graph/rows', 'sampled');
	const [x, y] = await placeOf(page, 3);
	await page.mouse.click(x, y);
	await expect(shown(page, 'Results')).toHaveText('1 row of the graph selection');
	await footer(page, 'Results').getByRole('button', { name: 'Some rows may be missing' }).hover();
	await expect(
		page.getByText(
			'Not all were found: no row of the dataset holds the words of 2 of the 4 clips.',
		),
	).toBeVisible();
});

test('the keys of a graph are on the page’s one sheet, which ? opens with the graph focused, and the palette does its acts on the entity selected', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	await nodes(page).focus();
	await page.keyboard.press('?');
	const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
	const keys = sheet.getByRole('region', { name: 'The Graph' });
	await expect(keys.getByRole('term')).toHaveCount(10);
	await expect(
		keys
			.getByRole('term')
			.filter({ hasText: 'Do the undone step again' })
			.locator('xpath=following-sibling::dd'),
	).toHaveText(/^\s*Ctrl\+Shift\+Z\s*$/);
	// A key pressed under the sheet is not the graph's.
	await page.keyboard.press('Control+z');
	await sheet.getByRole('heading', { name: 'Keyboard shortcuts' }).click();
	await page.keyboard.press('n');
	await expect(page.getByText(/^Only /)).toHaveCount(0);
	await page.keyboard.press('Escape');
	await expect(sheet).toHaveCount(0);

	const palette = page.getByRole('dialog', { name: 'Go to' });
	const offered = (name: RegExp) => palette.getByRole('option', { name });
	await page.keyboard.press('Control+k');
	await expect(offered(/^Find the paths from the node selected/)).toContainText(
		'no node of the graph is selected',
	);
	await expect(offered(/^Undo a step on the graph/)).toHaveAttribute('aria-disabled', 'true');
	await page.keyboard.press('Escape');
	// The page takes the pointer again a moment after the palette is gone.
	await expect(palette).toHaveCount(0);
	await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none');

	const [x, y] = await placeOf(page, 3);
	await page.mouse.click(x, y);
	await expect(page.getByRole('complementary', { name: 'The fleet' })).toBeVisible();
	await page.keyboard.press('Control+k');
	await offered(/^Add the neighbours of The fleet to the graph/).click();
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 6 relationships');
	await page.keyboard.press('Control+k');
	await offered(/^Undo a step on the graph/).click();
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 4 relationships');
});

test('the paths between two entities are listed in words, one is followed over the dimmed rest with its nodes numbered, and its rows are listed', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	await findPaths(page, 'The harvest', 'The fleet');
	const paths = page.getByRole('complementary', { name: 'The harvest to The fleet' });
	await expect(paths.getByRole('status')).toHaveText('1 shortest path, 3 steps.');
	const path = paths.getByRole('button', {
		name: 'Path 1: The harvest counted by The harbour master; The harbour master works at The harbour; The fleet came into The harbour',
	});
	await expect(path).toHaveAttribute('aria-pressed', 'true');
	await expect(path).toHaveText(
		'The harvest → counted by → The harbour master → works at → The harbour ← came into ← The fleet',
	);
	await page.mouse.move(0, 0);
	await expect
		.poll(async () => {
			const drawn = await graphDrawn(page);
			return drawn && { dimmed: drawn.dimmed, lit: drawn.lit, names: drawn.names.toSorted() };
		})
		.toEqual({
			dimmed: 2,
			lit: 3,
			names: ['1. The harvest', '2. The harbour master', '3. The harbour', '4. The fleet'],
		});
	await expect(shown(page, 'Results')).toHaveText('4 rows of the graph selection');

	await paths.getByRole('button', { name: 'Close the paths' }).click();
	await expect.poll(async () => (await graphDrawn(page))?.dimmed).toBe(0);
});

test('a path chosen in the list is brought into view whole, its names clear of the legend and the zoom controls, from wherever the reader had zoomed', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	const canvas = page.getByTestId('graph-canvas');
	const over = page.locator('[data-over-canvas]');
	await findPaths(page, 'The harvest', 'The fleet');
	const paths = page.getByRole('complementary', { name: 'The harvest to The fleet' });
	await expect(paths).toBeVisible();

	/** The numbered names that are cut by the canvas's edge or lie behind what is over it, and how many there are. */
	const badlyNamed = async () => {
		const [drawn, on, laid] = [
			await graphDrawn(page),
			await canvas.boundingBox(),
			await Promise.all((await over.all()).map((o) => o.boundingBox())),
		];
		if (!drawn || !on) return null;
		const path = drawn.names.flatMap((name, i) => (/^\d\. /.test(name) ? [i] : []));
		const bad = path.filter((i) => {
			const [left, top, wide, tall] = drawn.boxes[i]!;
			if (left < 0 || top < 0 || left + wide > on.width || top + tall > on.height) return true;
			return laid.some(
				(o) =>
					o !== null &&
					left < o.x - on.x + o.width &&
					left + wide > o.x - on.x &&
					top < o.y - on.y + o.height &&
					top + tall > o.y - on.y,
			);
		});
		return { named: path.length, bad: bad.map((i) => drawn.names[i]) };
	};
	await expect.poll(badlyNamed).toEqual({ named: 4, bad: [] });

	// Zoomed in towards its left, most of the path lies past the canvas's right edge.
	const { width, height } = (await canvas.boundingBox())!;
	await canvas.hover({ position: { x: width * 0.1, y: height / 2 } });
	await page.mouse.wheel(0, -1200);
	await expect.poll(async () => (await graphDrawn(page))?.zoom).toBeGreaterThan(2);
	await expect.poll(async () => (await badlyNamed())?.named).toBeLessThan(4);
	// The path followed is chosen again: nothing else of the graph changes.
	await paths.getByRole('button', { name: /^Path 1: / }).click();
	await expect.poll(badlyNamed).toEqual({ named: 4, bad: [] });
});

test('two entities nothing joins say there is no path within the bound, and a search its deadline stopped says that', async ({
	page,
	context,
}) => {
	const who = person('Barbara');
	await signIn(context, who);
	await open(page, 'max=graph');
	await findPaths(page, 'Winter', 'The fleet');
	const said = (name: string) =>
		page.getByRole('complementary', { name, exact: true }).getByRole('status');
	await expect(said('Winter to The fleet')).toHaveText('None within 6 steps.');

	await fault(page, who, '/api/graph/paths', 'stopped');
	await page.getByRole('button', { name: 'Close the paths' }).click();
	await findPaths(page, 'Soundings', 'The fleet');
	await expect(said('Soundings to The fleet')).toHaveText(
		'Not found in time: the search stopped at its limit of 10 s.',
	);
});

test('a graph of tables called anything draws its own node types, and a node’s rows are listed and lit in the atlas', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.goto('/datasets/lake~acme%24maps?panel=results&panel=graph');
	await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-ready', 'true');
	// Two node types, each with a node numbered 1, are two nodes, called in the legend as the description calls them.
	await expect(shown(page, 'Graph')).toHaveText('2 entities and 1 relationship');
	const legend = page.getByRole('group', { name: 'Types shown' });
	await expect(legend.getByRole('button')).toHaveText([/Building\s*1$/, /Place\s*1$/]);

	await openMore(page, 'Graph');
	await page.getByRole('button', { name: 'Cypher', exact: true }).click();
	await page.keyboard.press('Escape');
	const questions = page.getByRole('complementary', { name: 'Example questions' });
	await expect(questions).toContainText('MATCH (a:Building)-[r:STANDS_ON]->(b:Place)');
	await expect(questions).not.toContainText('Entity');

	const search = page.getByRole('combobox', { name: 'Search entities' });
	await search.fill('coast');
	await page.getByRole('option', { name: /^The coast/ }).click();
	await expect(page.getByRole('complementary', { name: 'The coast' })).toBeVisible();
	await expect(page).toHaveURL(/entity=Place%3A1&/);
	await expect(shown(page, 'Results')).toHaveText('1 row of the graph selection');
	await page.getByRole('tab', { name: /^Atlas/ }).click();
	await expect(shown(page, 'Atlas')).toHaveText('24 points · 1 result lit');
});

test('a link naming no node of the graph draws its overview, and says why', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	// Both node types number a node 1, so the key alone, which links once carried, names neither.
	await page.goto('/datasets/lake~acme%24maps?panel=graph&entity=1');
	const why = page.getByRole('status').filter({ hasText: 'The graph’s node was not selected' });
	await expect(why).toContainText('“1”');
	await expect(shown(page, 'Graph')).toHaveText('2 entities and 1 relationship');
	await expect(page).not.toHaveURL(/entity=/);
	await why.getByRole('button', { name: 'Dismiss' }).click();
	await expect(why).toHaveCount(0);

	// With the Graph not open it is said the same, and the results are the dataset's, no selection of none.
	await page.goto('/datasets/lake~acme%24maps?max=results&entity=1');
	await expect(why).toContainText('“1”');
	await expect(
		toolbar(page, 'Results').getByRole('button', { name: 'Clear the graph selection' }),
	).toHaveCount(0);
	await expect(shown(page, 'Results')).not.toContainText('selection');
	await expect(page).not.toHaveURL(/entity=/);

	// A dataset with no graph has no such node either.
	await page.goto('/datasets/lake~acme%24reels?entity=Place%3A1');
	await expect(
		page.getByText(
			'This link’s node of the graph was not selected: this dataset declares no knowledge graph.',
		),
	).toBeVisible();
});
