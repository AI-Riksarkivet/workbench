import { expect, type Locator, type Page } from '@playwright/test';

// A dock panel's two named parts (`#lib/dock/PanelFrame.svelte`): its toolbar, the group "<panel> tools", and its footer,
// "<panel> footer", whose first status is the count of what the panel shows. The toolbar's own groups are named for
// what they hold, in one order; More is a menu its button opens.

export const toolbar = (page: Page, panel: string): Locator =>
	page.getByRole('group', { name: `${panel} tools` });

export const footer = (page: Page, panel: string): Locator =>
	page.getByRole('group', { name: `${panel} footer` });

/** Open `panel` from the dock's own menu, which offers every panel, those the sidebar does not list included. */
export async function openPanel(page: Page, panel: string): Promise<void> {
	await page.getByRole('button', { name: 'Open a panel' }).last().click();
	await page.getByRole('menuitem', { name: panel, exact: true }).click();
}

/** The toolbar's groups, by the names the frame gives them. */
const SLOTS = ['Search', 'Scope', 'Filters', 'View', 'More'];

/** Open the panel's More, whose controls are then on the page. */
export const openMore = (page: Page, panel: string): Promise<void> =>
	toolbar(page, panel).getByRole('button', { name: 'More', exact: true }).click();

/** What the panel's footer says it shows. */
export const shown = (page: Page, panel: string): Locator =>
	footer(page, panel).getByRole('status');

/** How long what the panel shows took to load, which its footer says only of a slow one. */
export const slowLoad = (page: Page, panel: string): Locator =>
	footer(page, panel).getByRole('button', { name: /^Took / });

/** A box a person reads or presses, as its text and where it is drawn. */
export type Box = { text: string; x: number; y: number; width: number; height: number };

/** The boxes in `part` that the person reads or presses: every button and field, and every other element holding text
 *  of its own, each as its text and its box. */
const boxesOf = (part: Locator): Promise<Box[]> =>
	part.evaluate((root) => {
		const out: Box[] = [];
		const visit = (el: Element): void => {
			const r = el.getBoundingClientRect();
			// What is drawn for a screen reader alone (a pixel, clipped) is no box a person reads.
			if (r.width <= 1 || r.height <= 1 || getComputedStyle(el).visibility === 'hidden') return;
			const ownText = [...el.childNodes].some(
				(n) => n.nodeType === 3 && n.textContent!.trim() !== '',
			);
			if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) || ownText) {
				out.push({
					text: el.textContent!.trim() || (el.getAttribute('aria-label') ?? el.tagName),
					x: r.x,
					y: r.y,
					width: r.width,
					height: r.height,
				});
				return;
			}
			for (const child of el.children) visit(child);
		};
		for (const child of root.children) visit(child);
		return out;
	});

/** The boxes in a panel's footer that the person reads or presses. */
export const footerBoxes = (page: Page, panel: string): Promise<Box[]> =>
	boxesOf(footer(page, panel));

/** The boxes in a panel's toolbar that the person reads or presses. */
export const toolbarBoxes = (page: Page, panel: string): Promise<Box[]> =>
	boxesOf(toolbar(page, panel));

/** Whether two boxes share any area. */
export const overlap = (
	a: { x: number; y: number; width: number; height: number },
	b: { x: number; y: number; width: number; height: number },
): boolean =>
	a.x < b.x + b.width - 0.5 &&
	b.x < a.x + a.width - 0.5 &&
	a.y < b.y + b.height - 0.5 &&
	b.y < a.y + a.height - 0.5;

/** A panel toolbar's groups by their names, in the order the page draws them: top to bottom, then left to right. */
export async function groupsAsDrawn(page: Page, panel: string): Promise<string[]> {
	const groups = toolbar(page, panel).getByRole('group');
	const boxes = await groups.evaluateAll(
		(els, slots) =>
			els
				.map((el) => {
					const r = el.getBoundingClientRect();
					return { name: el.getAttribute('aria-label') ?? '', x: r.x, y: r.y, w: r.width };
				})
				.filter((g) => g.w > 0 && slots.includes(g.name)),
		SLOTS,
	);
	return boxes.sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x)).map((g) => g.name);
}

/** Every group's tabs, the groups as the dock lays them out: left to right, then top to bottom. Read once a dock is
 *  drawn: a page just loaded holds no tokens and leaves for the issuer and back first, and a reading made meanwhile is
 *  lost with the document it was made in ("Execution context was destroyed"). */
export async function dockGroups(page: Page): Promise<string[][]> {
	await page.locator('[role="tablist"]').first().waitFor({ state: 'attached' });
	return page.evaluate(() =>
		[...document.querySelectorAll('[role="tablist"]')]
			.map((list) => ({
				box: list.getBoundingClientRect(),
				tabs: (list.getAttribute('aria-owns') ?? '')
					.split(' ')
					.map((id) => document.getElementById(id)?.textContent?.trim() ?? ''),
			}))
			.sort((a, b) => a.box.x - b.box.x || a.box.y - b.box.y)
			.map((group) => group.tabs),
	);
}

/** Move the dock's split between its columns `split` and `split + 1` by the keyboard until `panel` is at most
 *  `width` pixels wide: left to narrow a panel left of it, right for one on its right. */
export async function narrow(
	page: Page,
	panel: string,
	split: number,
	key: 'ArrowLeft' | 'ArrowRight',
	width: number,
): Promise<void> {
	await drag(
		page,
		panel,
		split,
		key,
		(drawn) => drawn <= width,
		`${panel} narrowed to ${width} px`,
	);
}

/** The opposite of `narrow`: move the split until `panel` is at least `width` pixels wide. */
export async function widen(
	page: Page,
	panel: string,
	split: number,
	key: 'ArrowLeft' | 'ArrowRight',
	width: number,
): Promise<void> {
	await drag(page, panel, split, key, (drawn) => drawn >= width, `${panel} widened to ${width} px`);
}

async function drag(
	page: Page,
	panel: string,
	split: number,
	key: 'ArrowLeft' | 'ArrowRight',
	reached: (drawn: number) => boolean,
	message: string,
): Promise<void> {
	const region = page.getByRole('region', { name: panel, exact: true });
	// The split between two columns stands upright, unlike one inside a column.
	let handle: Locator | undefined;
	for (const candidate of await page
		.getByRole('separator', { name: `Resize pane ${split}` })
		.all()) {
		const box = (await candidate.boundingBox())!;
		if (box.height > box.width) handle = candidate;
	}
	await handle!.focus();
	await expect
		.poll(
			async () => {
				const drawn = (await region.boundingBox())!.width;
				if (!reached(drawn)) await page.keyboard.press(key);
				return reached(drawn);
			},
			{ message, intervals: [50] },
		)
		.toBe(true);
}
