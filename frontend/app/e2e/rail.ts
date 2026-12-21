import type { Locator, Page } from '@playwright/test';
import { EXPLORE, ANNOTATE } from '../src/lib/nav-names.ts';

// The app's one navigation, the sidebar, as every spec reaches it: its two halves by the words the app gives them
// (`src/lib/nav-names.ts`), so renaming a half changes no spec.

export { EXPLORE, ANNOTATE };

/** The sidebar's landmark. */
export const rail = (page: Page): Locator =>
	page.getByRole('navigation', { name: 'Pages', exact: true });

/** One of the sidebar's two halves of the product, by its word. */
export const railRow = (page: Page, word: typeof EXPLORE | typeof ANNOTATE): Locator =>
	rail(page).getByRole('link', { name: word, exact: true });

/** The rail itself, which carries `data-state` (`expanded` or `collapsed`). */
export const railState = (page: Page): Locator => page.locator('[data-slot="sidebar"][data-state]');

/** Open or collapse the rail by hand, as its toggle in the top bar does. */
export const toggleRail = (page: Page): Promise<void> =>
	page.getByRole('main').getByRole('button', { name: 'Toggle Sidebar' }).click();

/**
 * Open one of the project's screens (`Items`, `Browse`, …) from its row in the rail, as a reader does: open or as
 * icons, the row is a link named for its screen. The rows are the project's once its read answered, so they are waited
 * for, not assumed.
 */
export async function openScreen(page: Page, screen: string): Promise<void> {
	await rail(page)
		.getByRole('list', { name: 'Screens' })
		.getByRole('link', { name: screen, exact: true })
		.click();
}
