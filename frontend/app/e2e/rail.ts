import { expect, type Locator, type Page } from '@playwright/test';
import { EXPLORE, ANNOTATE } from '../src/lib/nav-names.ts';

// The app's one navigation, the sidebar, as every spec reaches it: its two rows by the words the app gives them
// (`src/lib/nav-names.ts`), so renaming a row changes no spec.

export { EXPLORE, ANNOTATE };

/** The sidebar's landmark. */
export const rail = (page: Page): Locator =>
	page.getByRole('navigation', { name: 'Pages', exact: true });

/** One of the sidebar's two top-level rows, by its word. */
export const railRow = (page: Page, word: typeof EXPLORE | typeof ANNOTATE): Locator =>
	rail(page).getByRole('link', { name: word, exact: true });

/** The rail itself, which carries `data-state` (`expanded` or `collapsed`). */
export const railState = (page: Page): Locator => page.locator('[data-slot="sidebar"][data-state]');

/** Open or collapse the rail by hand, as its toggle in the top bar does. */
export const toggleRail = (page: Page): Promise<void> =>
	page.getByRole('main').getByRole('button', { name: 'Toggle Sidebar' }).click();

/**
 * Do `action` (its whole name, `Delete Harbour`) to a saved view of `dataset` from its row in the rail, without
 * applying the view: from the row's own menu (`actions`, the row's `Actions for …` button) where the rail is open, or
 * from the rail's menu of the dataset where it is icons.
 */
export async function viewAction(
	page: Page,
	dataset: string,
	actions: string,
	action: string,
): Promise<void> {
	if ((await railState(page).getAttribute('data-state')) === 'collapsed')
		await rail(page)
			.getByRole('button', { name: `The dataset ${dataset}` })
			.click();
	else await rail(page).getByRole('button', { name: actions, exact: true }).click();
	await page.getByRole('menu').getByLabel(action, { exact: true }).click();
}

/**
 * Open one of the project's screens (`Items`, `Browse`, …) from its row in the rail, as a reader does: the row itself
 * where the rail is open, the project's menu where it is icons, and the sheet where the window is too narrow for a
 * rail. The rows are the project's once its read answered, so they are waited for, not assumed.
 */
export async function openScreen(page: Page, screen: string): Promise<void> {
	await expect(
		page.getByRole('main').getByRole('button', { name: 'Toggle Sidebar' }),
	).toBeVisible();
	// A window too narrow for the rail has none on the page: the toggle opens the sheet that holds it.
	if ((await railState(page).count()) === 0) await toggleRail(page);
	const row = rail(page).getByRole('link', { name: screen, exact: true });
	const flyout = rail(page).getByRole('button', { name: /^The project / });
	await expect(row.or(flyout)).toBeVisible();
	if (await row.isVisible()) return row.click();
	await flyout.click();
	await page.getByRole('menu').getByRole('menuitem', { name: screen, exact: true }).click();
}
