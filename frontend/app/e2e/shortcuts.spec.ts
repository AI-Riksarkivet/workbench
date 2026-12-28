import type { Locator, Page } from '@playwright/test';
import { expect, person, signIn, test } from './session';
import { openMore } from './panel';
import { popOut } from './popout';

// The one sheet of the page's keyboard shortcuts (`#lib/shell/shortcut-sheet.svelte`), made of the tables the page's own
// handlers ask, and what the open page offers to do in the command palette (`#lib/shell/page-actions.svelte.ts`).

const LETTERS = '/datasets/lake~acme%24letters';

const sheet = (page: Page): Locator => page.getByRole('dialog', { name: 'Keyboard shortcuts' });
/** The keys the sheet says do `what`, in the group headed `group`. */
const keysOf = (page: Page, group: string, what: string): Locator =>
	sheet(page)
		.getByRole('region', { name: group, exact: true })
		.getByRole('term')
		.filter({ hasText: what })
		.locator('xpath=following-sibling::dd');

test('? lists the dataset page’s shortcuts, and is a letter like any other while typing; the account menu, the palette and a panel’s Help open the same sheet', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	const box = page.locator('input[data-dataset-search]');
	await box.fill('');
	await box.press('?');
	await expect(box).toHaveValue('?');
	await expect(sheet(page)).toHaveCount(0);

	await box.blur();
	await page.keyboard.press('?');
	await expect(keysOf(page, 'The dataset', 'Search this dataset')).toHaveText('/');
	await expect(keysOf(page, 'Everywhere', 'Go to a place')).toHaveText(/^\s*Ctrl\+K\s*$/);
	// With nothing open the Player answers to no key.
	await expect(sheet(page).getByRole('region', { name: 'The Player' })).toHaveCount(0);
	await sheet(page).getByRole('searchbox', { name: 'Find a shortcut' }).fill('sidebar');
	await expect(sheet(page).getByRole('term')).toHaveText(['Open or collapse the sidebar']);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await expect(sheet(page)).toHaveCount(0);

	await page.getByRole('button', { name: 'Account' }).click();
	await page.getByRole('menuitem', { name: /^Keyboard shortcuts/ }).click();
	await expect(sheet(page)).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(sheet(page)).toHaveCount(0);

	await page.keyboard.press('Control+k');
	const palette = page.getByRole('dialog', { name: 'Go to' });
	await palette.getByRole('button', { name: /^Keyboard shortcuts/ }).click();
	await expect(sheet(page)).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(sheet(page)).toHaveCount(0);

	await openMore(page, 'Results');
	await page.getByRole('button', { name: 'Help', exact: true }).click();
	await page.getByRole('button', { name: /^All keyboard shortcuts/ }).click();
	await expect(sheet(page)).toBeVisible();
});

test('the palette does what the open page offers, one it cannot do now saying why, and finds a panel by what it is for', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(LETTERS);
	await expect(page.locator('input[data-dataset-search]')).toBeVisible();

	await page.keyboard.press('Control+k');
	const palette = page.getByRole('dialog', { name: 'Go to' });
	const refresh = palette.getByRole('option', { name: /^Refresh to the newest versions/ });
	await expect(refresh).toHaveAttribute('aria-disabled', 'true');
	await expect(refresh).toContainText('no newer version of a table is known');

	await page.keyboard.type('search this');
	const chosen = palette.getByRole('option', { selected: true });
	await expect(chosen).toContainText('Search this dataset');
	await page.keyboard.press('Enter');
	await expect(palette).toHaveCount(0);
	await expect(page.locator('input[data-dataset-search]')).toBeFocused();

	const downloaded = page.waitForEvent('download');
	await page.keyboard.press('Control+k');
	await expect(palette.getByRole('combobox')).toBeFocused();
	// A panel is found by what it is for.
	await page.keyboard.type('how long');
	await expect(chosen).toHaveText(/^\s*Load times\s*What was loaded to show this/);
	await palette.getByRole('combobox').fill('csv');
	await expect(chosen).toContainText('Download CSV');
	await page.keyboard.press('Enter');
	expect((await downloaded).suggestedFilename()).toMatch(/\.csv$/);
});

test('the sheet lists the Label grid’s shortcuts, and the labeling canvas’s with the tools its item takes, which the palette turns off in view mode, saying so', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	await page.goto('/projects/sorting?tab=label');
	await expect(page.getByRole('grid')).toBeVisible();
	await page.keyboard.press('?');
	await expect(keysOf(page, 'The Label grid', 'Label it, and go to the next')).toHaveText('1–9');
	await expect(keysOf(page, 'The Label grid', 'Undo')).toHaveText(/^\s*Ctrl\+Z\s*$/);
	await page.keyboard.press('Escape');

	await page.goto('/projects/pages/tasks/pages-t1');
	await expect(page.getByTestId('annotator-toolbar')).toBeVisible();
	await page.keyboard.press('?');
	await expect(keysOf(page, 'Tools', 'Rectangle')).toHaveText('B');
	await expect(keysOf(page, 'The work', 'Save')).toHaveText(/^\s*Ctrl\+S\s*$/);
	await expect(sheet(page).getByRole('region', { name: 'The Label grid' })).toHaveCount(0);

	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'Edit mode' }).click();
	await page.keyboard.press('Control+k');
	const palette = page.getByRole('dialog', { name: 'Go to' });
	const rectangle = palette.getByRole('option', { name: /^Tool: Rectangle/ });
	await expect(rectangle).toHaveAttribute('aria-disabled', 'true');
	await expect(rectangle).toContainText('the canvas is in view mode');
	await expect(palette.getByRole('option', { name: /^Tool: Pan/ })).not.toHaveAttribute(
		'aria-disabled',
		'true',
	);
});

for (const { key, name } of [
	{ key: 'Control+k', name: 'Go to' },
	{ key: '?', name: 'Keyboard shortcuts' },
])
	test(`${key} opens “${name}” in the window it is pressed in, also while it is open in another, and takes the pointer and gives back the focus there alone`, async ({
		page,
		context,
	}) => {
		await signIn(context, person('Ada'));
		await page.goto(`${LETTERS}?row=letter-001&row=0`);
		const popout = await popOut(page, 'Player');
		const here = page.getByRole('button', { name: /^Tables and versions/ });
		const there = popout.getByRole('button', { name: 'Next page' });
		const layer = (on: Page): Locator => on.getByRole('dialog', { name });
		/** Whether the page and the popped-out window are held by a dialog: what is behind one takes no press. */
		const held = (): Promise<boolean[]> =>
			Promise.all(
				[page, popout].map((on) =>
					on.evaluate(() => getComputedStyle(document.body).pointerEvents === 'none'),
				),
			);
		await there.focus();
		await here.focus();

		await page.keyboard.press(key);
		await expect(layer(page)).toBeVisible();
		await expect.poll(held).toEqual([true, false]);
		await popout.keyboard.press(key);
		await expect(layer(popout)).toBeVisible();
		await expect(layer(page)).toHaveCount(0);
		await expect.poll(held).toEqual([false, true]);
		await popout.keyboard.press('Escape');
		await expect(layer(popout)).toHaveCount(0);
		await expect(there).toBeFocused();
		await expect(here).toBeFocused();
		await expect.poll(held).toEqual([false, false]);

		await popout.keyboard.press(key);
		await expect(layer(popout)).toBeVisible();
		await page.keyboard.press(key);
		await expect(layer(page)).toBeVisible();
		await expect(layer(popout)).toHaveCount(0);
		await page.keyboard.press('Escape');
		await expect(here).toBeFocused();

		await popout.keyboard.press(key);
		await expect(layer(popout)).toBeVisible();
		await popout.close();
		await here.click();
		await expect(page.getByRole('button', { name: 'Check for newer versions' })).toBeVisible();
	});
