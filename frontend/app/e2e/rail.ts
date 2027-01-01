import type { Locator, Page } from '@playwright/test';
import { DATA, HOME, WORK } from '../src/lib/nav-names.ts';

// The app's one navigation, the sidebar, as every spec reaches it: its places by the words the app gives them
// (`src/lib/nav-names.ts`), so renaming one changes no spec.

export { DATA, HOME, WORK };

/** The sidebar's landmark. */
export const rail = (page: Page): Locator =>
	page.getByRole('navigation', { name: 'Pages', exact: true });

/** One of the menu's places, by its word, whether the rail is open or icons. */
export const railRow = (page: Page, word: typeof HOME | typeof DATA | typeof WORK): Locator =>
	rail(page).getByRole('list', { name: 'Places' }).getByRole('link', { name: word, exact: true });

/** The rail itself, which carries `data-state` (`expanded` or `collapsed`). */
export const railState = (page: Page): Locator => page.locator('[data-slot="sidebar"][data-state]');

/** Open or collapse the rail by hand, as its toggle in the top bar does. */
export const toggleRail = (page: Page): Promise<void> =>
	page.getByRole('main').getByRole('button', { name: 'Toggle Sidebar' }).click();

/** Wait until the rail stands where it was sliding to: its transitions run to their end, or ended by the page changing
 * under them. */
export const slid = (page: Page): Promise<unknown> =>
	page.evaluate(() =>
		Promise.allSettled(
			document
				.getAnimations()
				.filter((a) => a instanceof CSSTransition)
				.map((a) => a.finished),
		),
	);

/** The row of one of the open dataset's panels, by the panel's name. */
export const panelRow = (page: Page, panel: string): Locator =>
	rail(page).getByRole('link', { name: panel, exact: true });

/**
 * Open one of the project's screens (`Items`, `Settings`, `Publish`) from its row in the rail, as a reader does: open or as
 * icons, the row is a link named for its screen. The rows are the project's once its read answered, so they are waited
 * for, not assumed.
 */
export async function openScreen(page: Page, screen: string): Promise<void> {
	await rail(page)
		.getByRole('list', { name: 'Screens' })
		.getByRole('link', { name: screen, exact: true })
		.click();
}

/** Show another view of a project's items, as its screen names it beside how many it holds. */
export async function openItems(
	page: Page,
	view: 'To label' | 'To review' | 'Labeled' | 'All',
): Promise<void> {
	await page
		.getByRole('radiogroup', { name: 'Which items' })
		.getByRole('radio', { name: new RegExp(`^${view}\\b`) })
		.click();
}
