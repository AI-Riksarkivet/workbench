import type { Locator, Page, Request } from '@playwright/test';
import { entered, expect, test, person, signIn } from './session';

// Classes under other classes: made in a new project's rows, in its YAML and in a project's settings, chosen on a
// picture, a recording, a text and in the Label grid, hidden with their branch, and asked for by a class above them. The
// project is `estate` of `e2e/mock-projects.ts`: Letter, which only groups, over Private letter (over Love letter) and
// Official letter; then Map and Seal.

/** A request's classes, each with what it stands under and whether it only groups. */
const classesOf = (request: Request): [string, string | null, boolean][] =>
	(
		request.postDataJSON() as {
			ontology: { classes: { name: string; parent?: string | null; group?: boolean }[] };
		}
	).ontology.classes.map((c) => [c.name, c.parent ?? null, c.group ?? false]);
const sent = (page: Page, method: string, path: RegExp): Promise<Request> =>
	page.waitForRequest((req) => req.method() === method && path.test(req.url()));
/** The class every label a save sends has. */
const labelsIn = (request: Request): string[] => {
	const body = request.postDataJSON() as {
		inserts?: { label: string }[];
		spans?: { inserts?: { label: string }[] };
	};
	return [...(body.inserts ?? []), ...(body.spans?.inserts ?? [])].map((one) => one.label);
};
const saved = (page: Page): Promise<Request> => sent(page, 'POST', /\/api\/annotations\//);
const picker = (page: Page): Locator => page.getByTestId('class-picker');
const branch = (of: Locator, name: string): Locator =>
	of.getByRole('treeitem', { name: new RegExp(`^${name}\\b`) });

test('three levels are made in a new project’s rows, by the menu and by Tab, and are the same in its YAML', async ({
	page,
	context,
}) => {
	await signIn(context, person('Manager'));
	await page.goto('/projects');
	await page.getByRole('button', { name: 'New project' }).click();
	await page.getByRole('combobox', { name: 'Task template' }).click();
	await page.getByRole('option', { name: 'Classification (whole item)' }).click();
	await page.getByLabel('Short name').fill('letters-by-kind');
	const rows = page.getByTestId('template-class-row');
	const name = (i: number): Locator => rows.nth(i).getByLabel('Class name');
	const menu = async (i: number, item: string): Promise<void> => {
		await rows.nth(i).getByRole('button', { name: /^Move/ }).click();
		await page.getByRole('menuitem', { name: item, exact: true }).click();
		await expect(page.getByRole('menu')).toHaveCount(0);
	};
	while ((await rows.count()) > 1) {
		const before = await rows.count();
		await rows
			.nth(before - 1)
			.getByRole('button', { name: /^Remove/ })
			.press('Enter');
		await expect(rows).toHaveCount(before - 1);
		await expect(name(before - 2)).toBeFocused();
	}
	await name(0).fill('Letter');
	// While a name is typed it may be another's: that is said, and the page stands.
	await page.getByTestId('add-class').click();
	await name(1).pressSequentially('Letter');
	await rows.nth(1).getByRole('button', { name: 'Tag' }).click();
	await expect(page.getByTestId('task-faults')).toHaveText('Two labels are called “Letter”.');
	await expect(page.getByTestId('preview-tags')).toContainText('Letter');
	await rows.nth(1).getByRole('button', { name: 'Remove Letter' }).press('Enter');
	await expect(rows).toHaveCount(1);
	await expect(page.getByTestId('task-faults')).toHaveCount(0);
	for (const [i, one] of ['Private letter', 'Love letter', 'Seal'].entries()) {
		await page.getByTestId('add-class').click();
		await name(i + 1).fill(one);
	}
	await rows
		.first()
		.getByLabel(/^What Letter means/)
		.fill('One person writes to another.');

	// Before a name, Tab puts its class under the one before it; a field reached by Tab goes on by Tab.
	await name(1).press('Home');
	await name(1).press('Tab');
	await expect(name(1)).toBeFocused();
	await menu(2, 'Private letter');
	await expect(
		rows.nth(2).getByRole('button', { name: 'Move Love letter', exact: true }),
	).toBeFocused();
	await name(3).press('Home');
	await name(3).press('Tab');
	await name(3).press('Shift+Tab');
	await expect(name(3)).toBeFocused();
	// The focus goes with the row a menu moves, not to the one that took its place.
	for (const [i, item, said, to] of [
		[0, 'Seal', 'Move or remove Letter', 1],
		[1, 'Take out of Seal', 'Move or remove Letter', 1],
		[0, 'Letter', 'Move Seal', 3],
		[3, 'Take out of Letter', 'Move Seal', 3],
	] as const) {
		await menu(i, item);
		await expect(rows.nth(to).getByRole('button', { name: said, exact: true })).toBeFocused();
	}
	// It says what holds of it from above, and has only what it was given itself.
	await expect(rows.nth(2).getByPlaceholder('Letter: One person writes to another.')).toBeVisible();
	await page.getByRole('checkbox', { name: /^Letter only groups/ }).click();

	await page.getByTestId('task-view-yaml').click();
	const yaml = await page.getByTestId('task-yaml').inputValue();
	expect(yaml).toContain('parent: Private letter');
	expect(yaml.match(/group:/g)).toHaveLength(1);
	expect(yaml).not.toContain('transcribe:');
	// A class nothing marks is named there and in the rows, and nothing is made while one is.
	const create = page.getByRole('button', { name: 'Create project' });
	const unmarked = page.getByTestId('task-faults').getByRole('listitem');
	await page
		.getByTestId('task-yaml')
		.fill(yaml.replace('group: true\n    ', '').replace('tag: true', 'tag: false'));
	await expect(unmarked).toHaveText([
		/^“Letter”.*only a group/,
		/^“Private letter”/,
		/^“Love letter”/,
	]);
	await expect(create).toBeDisabled();
	await page.getByTestId('task-view-form').click();
	await rows.nth(3).getByRole('button', { name: 'Rectangle' }).click();
	await expect(unmarked).toHaveText([/^“Seal”/]);
	await page.getByTestId('task-view-yaml').click();
	await expect(unmarked).toHaveText([/^“Seal”/]);
	await expect(create).toBeDisabled();
	// What is written there is what the project is made of.
	await page.getByTestId('task-yaml').fill(yaml.replace('name: Seal', 'name: Wax seal'));
	await expect(page.getByTestId('task-faults')).toHaveCount(0);
	await page.getByTestId('task-view-form').click();
	const posted = sent(page, 'POST', /\/api\/annotator\/projects$/);
	await create.click();

	const request = await posted;
	expect(classesOf(request)).toEqual([
		['Letter', null, true],
		['Private letter', 'Letter', false],
		['Love letter', 'Private letter', false],
		['Wax seal', null, false],
	]);
	const { ontology } = request.postDataJSON() as { ontology: { classes: { tools: string[] }[] } };
	expect(ontology.classes.map((c) => c.tools)).toEqual([['tag'], [], [], ['bbox']]);
});

test('a project’s settings put a class under another, and one with others under it is removed after a yes that counts them', async ({
	page,
	context,
}) => {
	await signIn(context, person('Manager'));
	await page.goto('/projects/estate?tab=settings');
	await page.getByTestId('edit-ontology-trigger').click();
	const editor = page.getByTestId('edit-ontology');
	const rows = editor.getByTestId('class-row');
	await expect(rows).toHaveCount(6);
	await expect(editor.getByRole('combobox', { name: 'Marked as' })).toBeFocused();
	const menu = async (name: string, item: string): Promise<void> => {
		await editor.getByRole('button', { name: new RegExp(`^Move( or remove)? ${name}$`) }).click();
		await page.getByRole('menuitem', { name: item, exact: true }).click();
		await expect(page.getByRole('menu')).toHaveCount(0);
	};
	const focused = (name: string): Promise<void> =>
		expect(editor.getByRole('button', { name: `Move ${name}`, exact: true })).toBeFocused();
	// The focus goes with the row that moves, wherever it lands.
	await menu('Official letter', 'Take out of Letter');
	await focused('Official letter');
	await menu('Official letter', 'Seal');
	await focused('Official letter');
	await menu('Official letter', 'Letter');
	await focused('Official letter');
	await menu('Seal', 'Map');
	await focused('Seal');
	await editor.getByRole('button', { name: 'Add a class' }).click();
	await expect(editor.getByLabel('Name of class 7')).toBeFocused();
	await page.keyboard.type('Chart');
	await menu('Private letter', 'Remove');
	const ask = page.getByRole('alertdialog', { name: 'Remove Private letter?' });
	await expect(ask).toContainText('The class under it goes with it.');
	await ask.getByRole('button', { name: 'Remove 2 classes' }).click();
	await expect(rows).toHaveCount(5);
	await expect(editor.getByLabel('Name of class 2')).toBeFocused();
	// One with none under it goes at a press, and the keyboard goes on from the row that took its place.
	await editor.getByRole('button', { name: 'Remove Official letter' }).press('Enter');
	await expect(rows).toHaveCount(4);
	await expect(editor.getByLabel('Name of class 2')).toBeFocused();
	await expect(editor.getByLabel('Name of class 2')).toHaveValue('Map');

	const patched = sent(page, 'PATCH', /\/ontology$/);
	await editor.getByRole('button', { name: 'Save' }).click();

	expect(classesOf(await patched)).toEqual([
		['Letter', null, false],
		['Map', null, false],
		['Seal', 'Map', false],
		['Chart', null, false],
	]);
});

test('a region of a picture takes a class by opening its branch and by typing it, never the class that groups, and hiding that class hides them', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/estate/tasks/estate-page?project=estate');
	const canvas = page.getByTestId('canvas-region');
	await expect(canvas).toHaveAttribute('data-ready', 'true');
	await entered(page);
	const draw = async (fx: number): Promise<void> => {
		await expect
			.poll(() =>
				page.getByTestId('image-stage').evaluate((el) => {
					const [w = 0, h = 0] = (el.getAttribute('data-fitted') ?? '').split('x').map(Number);
					const box = el.getBoundingClientRect();
					return Math.abs(w - box.width) < 1 && Math.abs(h - box.height) < 1;
				}),
			)
			.toBe(true);
		const box = (await page.locator('canvas').first().boundingBox())!;
		await page.keyboard.press('b');
		await page.mouse.move(box.x + box.width * fx, box.y + box.height * 0.7);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width * (fx + 0.06), box.y + box.height * 0.8, { steps: 4 });
		await page.mouse.up();
		await expect(picker(page)).toBeVisible();
	};

	// While little is marked the guide has the room the list of it leaves: it is whole in a window of 1280 by 720.
	await page.setViewportSize({ width: 1280, height: 720 });
	await expect(page.getByTestId('guide-classes')).toBeVisible();
	await expect
		.poll(() =>
			page.getByTestId('sidebar-guide').evaluate((el) => el.scrollHeight - el.clientHeight),
		)
		.toBe(0);

	await draw(0.4);
	await expect(picker(page).getByRole('treeitem')).toHaveCount(3);
	// Enter on a class that only groups opens it, and chooses nothing.
	await page.keyboard.press('Enter');
	await expect(branch(picker(page), 'Letter')).toHaveAttribute('aria-expanded', 'true');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('ArrowRight');
	await expect
		.poll(async () => {
			const [list, area] = [await picker(page).boundingBox(), await canvas.boundingBox()];
			return list!.y + list!.height <= area!.y + area!.height;
		}, 'the picker with its branches open is whole in the canvas')
		.toBe(true);
	await page.keyboard.press('Enter');
	await expect(picker(page)).toHaveCount(0);

	// The branch of the class used last is open.
	await draw(0.52);
	await expect(branch(picker(page), 'Love letter')).toHaveAttribute('aria-selected', 'true');
	await page.keyboard.type('offi');
	// What is found is a list, each with the classes it stands under.
	await expect(picker(page).getByRole('option')).toHaveCount(1);
	await expect(picker(page).getByRole('option')).toHaveAccessibleName(/^Official letter Letter/);
	await page.keyboard.press('Enter');
	await expect(picker(page)).toHaveCount(0);

	const layers = page.getByTestId('layer-panel');
	await layers.getByRole('button', { name: 'Hide layer Letter and the 3 under it' }).click();
	await expect(layers.getByRole('button', { name: 'Show layer Love letter' })).toBeVisible();
	await expect(layers.getByRole('button', { name: 'Hide layer Map' })).toBeVisible();

	const save = saved(page);
	await page.keyboard.press('Control+s');
	expect(labelsIn(await save)).toEqual(['Love letter', 'Official letter']);

	// The model answers a box it calls Letter, which is no label: it is proposed with no class, for the person to give.
	await page.getByTestId('assist-open').click();
	await page.getByTestId('assist-prompt').fill('letter');
	await page
		.locator('[data-testid="assist-model"][data-model="stand-in-detector"]')
		.getByRole('button', { name: 'Find' })
		.click();
	await expect(page.getByTestId('canvas-notice')).toContainText('1 proposal from');
	const proposed = page
		.getByTestId('annotation-list')
		.getByRole('listitem')
		.filter({ hasText: 'stand-in-detector' });
	await expect(proposed).toContainText('No class yet');
	await proposed.getByRole('button').first().click();
	// With it open, what to do with the item and the Layers are both still in the window.
	await expect(page.getByTestId('annotation-detail')).toContainText('No class yet');
	await expect(page.getByRole('button', { name: 'Submit for review' })).toBeInViewport({
		ratio: 1,
	});
	await expect(page.getByTestId('layer-panel')).toBeInViewport();
	// Every class that may be chosen has its button there and over the picture.
	await expect(page.getByTestId('class-chips').getByRole('button')).toHaveCount(5);
	await expect(page.getByTestId('all-classes')).toHaveCount(0);
	await page.keyboard.press('a');
	await expect(page.getByTestId('submit-check')).toContainText('1 region without a class');
});

test('a stretch of a recording and the words of a text take a class at any level from the same list', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/estate/tasks/estate-sound?project=estate');
	const strip = page.getByTestId('time-strip');
	await expect(strip).toHaveAttribute('data-ready', 'true');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(strip).toHaveAttribute('data-view', '1.50-4.50');
	const box = (await strip.boundingBox())!;
	await page.mouse.move(box.x + box.width * 0.3, box.y + 90);
	await page.mouse.down();
	await page.mouse.move(box.x + box.width * 0.6, box.y + 90, { steps: 5 });
	await page.mouse.up();
	await expect(picker(page)).toBeVisible();
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('region-label')).toHaveText('Private letter');
	const region = saved(page);
	await page.keyboard.press('Control+s');
	expect(labelsIn(await region)).toEqual(['Private letter']);

	await page.goto('/projects/estate/tasks/estate-text?project=estate');
	await expect(page.getByTestId('text-canvas')).toHaveAttribute('data-ready', 'true');
	await page
		.getByTestId('text-document-line-0')
		.locator('[data-offset]')
		.first()
		.dblclick({ position: { x: 45, y: 8 } });
	await expect(picker(page)).toBeVisible();
	await page.keyboard.type('love');
	// The words it takes from the class the path beside it ends in do not name that class again.
	await expect(picker(page).getByRole('option')).toHaveAccessibleName(
		/^Love letter Letter › Private letter Between people/,
	);
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('span-tag')).toHaveText('Love letter');
	const span = saved(page);
	await page.keyboard.press('Control+s');
	expect(labelsIn(await span)).toContain('Love letter');
});

test('the Label grid labels from the same list by the keyboard, and a class filters the items of every class under it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/estate?tab=label');
	const cell = (id: string): Locator =>
		page.locator(`[data-testid="grid-cell"][data-task="${id}"]`);
	const labels = (id: string): Locator => cell(id).getByTestId('grid-cell-labels');
	const menu = page.getByTestId('class-menu');
	// Each class that may be chosen has its button, so no other stands for the list: a key opens it at the item.
	await expect(page.getByTestId('grid-palette').getByTestId(/^grid-label-/)).toHaveCount(5);
	await expect(page.getByTestId('all-classes')).toHaveCount(0);
	await cell('estate-0').focus();
	await page.keyboard.press('c');
	await expect(menu.getByRole('treeitem')).toHaveCount(3);
	const [at, list] = [await cell('estate-0').boundingBox(), await menu.boundingBox()];
	expect(Math.abs(list!.x - at!.x)).toBeLessThan(16);
	await page.keyboard.press('Escape');
	await expect(cell('estate-0')).toBeFocused();
	await expect(menu).toHaveCount(0);
	await page.keyboard.press('c');
	await expect(menu.getByRole('combobox')).toBeFocused();
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('Enter');
	await expect(labels('estate-0')).toHaveText('Love letter');
	// The first nine that may be chosen keep a digit each, whatever is open: Official letter is the third.
	await expect(menu).toHaveCount(0);
	await cell('estate-1').focus();
	await page.keyboard.press('3');
	await expect(labels('estate-1')).toHaveText('Official letter');
	await cell('estate-2').focus();
	await page.keyboard.press('4');
	await expect(labels('estate-2')).toHaveText('Map');

	await page.goto('/projects/estate?tab=items');
	await page.getByRole('combobox', { name: 'Filter by class' }).click();
	await page.getByRole('option', { name: 'Letter', exact: true }).click();
	await expect(page).toHaveURL(/label=Letter/);
	await expect(page.locator('tbody').getByRole('row')).toHaveCount(2);
});

test('with more classes than have a button, the Label grid’s “All classes” opens the list of them and has the focus back', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.route(/\/api\/annotator\/projects\/estate(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { project: { ontology: { classes: object[] } } };
		const { classes } = body.project.ontology;
		for (let k = 1; k <= 6; k += 1) classes.push({ ...classes.at(-1), name: `Seal ${k}` });
		await route.fulfill({ response: answer, json: body });
	});
	await page.goto('/projects/estate?tab=label');
	const cell = page.locator('[data-testid="grid-cell"][data-task="estate-0"]');
	const menu = page.getByTestId('class-menu');
	const all = page.getByTestId('all-classes');
	await expect(page.getByTestId('grid-palette').getByTestId(/^grid-label-/)).toHaveCount(9);
	await cell.focus();
	await all.click();
	await expect(menu.getByRole('combobox')).toBeFocused();
	await page.keyboard.type('Seal 6');
	await expect(menu.getByRole('option')).toHaveCount(1);
	await page.keyboard.press('Escape');
	await expect(menu).toHaveCount(0);
	await expect(cell).toBeFocused();
	await all.click();
	await page.keyboard.type('offi');
	await page.keyboard.press('Enter');
	await expect(cell.getByTestId('grid-cell-labels')).toHaveText('Official letter');
});
