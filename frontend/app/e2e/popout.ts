import type { Page } from '@playwright/test';

/**
 * Pop `panel` out of the dock into a window of its own (its tab must be in front), and that window.
 *
 * While any route of the page or its context is set (`page.route`, `context.route`), the popout window's copies of the
 * page's stylesheets are never answered, so its panel is shown unstyled once the wait for them is over (4 s,
 * `popout-styles.ts` of `@ui-kit/core/dock`): a test that pops a panel out routes nothing then, or `unrouteAll`s first.
 */
export async function popOut(page: Page, panel: string): Promise<Page> {
	const opened = page.waitForEvent('popup');
	await page.getByRole('button', { name: `Pop out ${panel}` }).click();
	return opened;
}

/**
 * Let `page` stand for a page that renders no frame while a window it opened is resized, as a page behind its popout
 * window may. A ResizeObserver delivers at the rendering of the window it was made in, so one of the page's window
 * observing an element of the popout's says nothing until the page renders again. Chromium gives a test no way to
 * stop a page's rendering outright (frozen by DevTools' `Page.setWebLifecycleState`, or behind its popout with focus
 * emulation off, the page still renders about once a second, and a resized popout's sizes reached the page's
 * observers within 12 to 306 ms), so while `whileOpenerRendersNothing` runs, each observer of the page's window keeps
 * back what it would say of another window's elements. Called before the page loads.
 */
export async function emulateOpenerWithoutFrames(page: Page): Promise<void> {
	await page.addInitScript(() => {
		const Native = window.ResizeObserver;
		let held = false;
		Object.defineProperty(window, '__e2eHoldForeignSizes', {
			value: (on: boolean) => {
				held = on;
			},
		});
		window.ResizeObserver = class extends Native {
			constructor(callback: ResizeObserverCallback) {
				super((entries, observer) => {
					const told = held
						? entries.filter((entry) => entry.target.ownerDocument === document)
						: entries;
					if (told.length > 0) callback(told, observer);
				});
			}
		};
	});
}

/** Run `act` while `page` (set up by `emulateOpenerWithoutFrames`) renders no frame for its popout windows. */
export async function whileOpenerRendersNothing(
	page: Page,
	act: () => Promise<void>,
): Promise<void> {
	const hold = (on: boolean) =>
		page.evaluate((value) => {
			const opener = window as unknown as { __e2eHoldForeignSizes: (on: boolean) => void };
			opener.__e2eHoldForeignSizes(value);
		}, on);
	await hold(true);
	try {
		await act();
	} finally {
		await hold(false);
	}
}
