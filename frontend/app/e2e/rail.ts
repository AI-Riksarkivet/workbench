import type { Locator, Page } from '@playwright/test';
import { EXPLORE, ANNOTATE } from '../src/lib/nav-names.ts';

// The app's one navigation, the sidebar, as every spec reaches it: its two halves by the words the app gives them
// (`src/lib/nav-names.ts`), so renaming a half changes no spec.

export { EXPLORE, ANNOTATE };

/** The sidebar's landmark. */
export const rail = (page: Page): Locator =>
	page.getByRole('navigation', { name: 'Pages', exact: true });

type Half = typeof EXPLORE | typeof ANNOTATE;

/** One of the sidebar's two halves of the product, by its word, where the rail is open. */
export const railRow = (page: Page, word: Half): Locator =>
	rail(page).getByRole('link', { name: word, exact: true });

/** The halves where the rail is icons: one button, which says the half the page is in and offers the other. */
export const railSwitch = (page: Page): Locator =>
	rail(page).getByRole('button', { name: /switch to/ });

/** What the pressed switch offers: each half by its word. */
export const offered = (page: Page, word: Half): Locator =>
	page.getByRole('menu').getByRole('menuitem', { name: word });

/** Go to a half of the product from the rail as icons. */
export async function switchTo(page: Page, word: Half): Promise<void> {
	await railSwitch(page).click();
	await offered(page, word).click();
}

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
