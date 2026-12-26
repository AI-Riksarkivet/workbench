/**
 * `@workbench/atlas` in an app that is not the workbench (`frontend/examples/atlas`), served by itself with no service of
 * the workbench's: the example over a million points of a Lance table its own small server opens
 * (`examples/atlas/app.py`), and the page beside it that does what the example does not (`suite/`).
 */
import type { Locator, Page } from '@playwright/test';
import { drawnPixels } from './canvas-pixels';
import { ATLAS_EXAMPLE_PORT } from './ports';
import { expect, test } from './session';

const EXAMPLE = `http://localhost:${ATLAS_EXAMPLE_PORT}`;

/** The last frame a map of the page drew: its points and its camera, and whether nothing is on its way. */
interface Drawn {
	pointsDrawn: number;
	camera: { x: number; y: number; scale: number };
	still: boolean;
}
const drawn = (page: Page): Promise<Drawn | undefined> =>
	page.evaluate(() => (window as unknown as { __atlasStats?: Drawn }).__atlasStats);

/** Resolve once the page's one map stands still over points it drew. */
async function atRest(page: Page): Promise<void> {
	await expect
		.poll(async () => {
			const last = await drawn(page);
			return last !== undefined && last.pointsDrawn > 0 && last.still;
		})
		.toBe(true);
}

/** Drag over a canvas through places given as shares of its width and height. */
async function drag(page: Page, canvas: Locator, through: [number, number][]): Promise<void> {
	const box = (await canvas.boundingBox())!;
	const [first, ...rest] = through.map(
		([x, y]) => [box.x + box.width * x, box.y + box.height * y] as const,
	);
	await page.mouse.move(...first!);
	await page.mouse.down();
	for (const place of rest) await page.mouse.move(...place, { steps: 4 });
	await page.mouse.up();
}

test('the example draws a table of a million points from its sample, pans, and a lasso fills its items and their statistics', async ({
	page,
}) => {
	// Each step of a drag waits for a frame, and the CPU draws the whole sample in each: 13 s on
	// an idle host.
	test.slow();
	await page.goto(EXAMPLE);
	const canvas = page.getByTestId('atlas-canvas');
	await expect(page.getByText('1,000,000 points')).toBeVisible();
	await atRest(page);
	const before = (await drawn(page))!.camera;
	await page.getByRole('button', { name: 'Pan' }).click();
	await drag(page, canvas, [
		[0.5, 0.5],
		[0.6, 0.5],
	]);
	await expect.poll(async () => (await drawn(page))!.camera.x).toBeLessThan(before.x);
	await atRest(page);

	await expect(page.getByText('Draw round some points to see what they are.')).toBeVisible();
	await page.getByRole('button', { name: 'Lasso' }).click();
	await drag(page, canvas, [
		[0.4, 0.3],
		[0.6, 0.3],
		[0.6, 0.6],
		[0.4, 0.6],
	]);
	const items = page.getByRole('listbox', { name: 'Items selected' });
	await expect(items.getByRole('option').first()).toHaveAccessibleName(/^Recording \d{4} · \d+$/);
	// Each picture is the document's own, read when its tile is shown.
	await expect
		.poll(() =>
			items
				.locator('img')
				.first()
				.evaluate((img: HTMLImageElement) => img.naturalWidth),
		)
		.toBeGreaterThan(0);
	await items.focus();
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('Enter');
	await expect(items.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
	// The groups are counted from the chunks held, the numbers' spread is the table's own answer.
	const language = page.getByRole('region', { name: 'Language' });
	await expect(language.getByRole('listitem').first()).toBeVisible();
	const seconds = page.getByRole('region', { name: 'Seconds' });
	await seconds.scrollIntoViewIfNeeded();
	await expect(seconds).toHaveAttribute('aria-busy', 'false');
	await expect(seconds.getByRole('group')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.getByText('Draw round some points to see what they are.')).toBeVisible();
});

test('two maps of one source each draw its points, one goes on drawing once the other is gone, and each says what is pointed at and picked by its key', async ({
	page,
}) => {
	await page.goto(`${EXAMPLE}/suite/`);
	const [first, second] = ['First', 'Second'].map((name) =>
		page.getByRole('region', { name }).getByTestId('atlas-canvas'),
	);
	for (const canvas of [first!, second!])
		await expect.poll(() => drawnPixels(page, canvas)).toBeGreaterThan(100);
	await page.getByRole('button', { name: 'Close the first' }).click();
	await expect(first!).toHaveCount(0);
	await atRest(page);
	await drag(page, second!, [
		[0.02, 0.02],
		[0.98, 0.02],
		[0.98, 0.98],
		[0.02, 0.98],
	]);
	await expect(page.getByLabel('Picked')).toHaveText(/^0 1 2 .* 399$/);
	// The page writes the four hundred it picked above the maps, which takes height from them: the map is measured each
	// time it is pointed at, where the camera has the point by then.
	await expect
		.poll(async () => {
			const box = (await second!.boundingBox())!;
			const { camera } = (await drawn(page))!;
			await page.mouse.move(
				box.x + box.width / 2 + (10 - camera.x) * camera.scale,
				box.y + box.height / 2 + (10 - camera.y) * camera.scale,
			);
			return await page.getByLabel('Under the pointer').textContent();
		})
		.toBe('210');
	await page.mouse.move(1, 1);
	await expect(page.getByLabel('Under the pointer')).toHaveText('nothing');
});

test('points coloured by a number none of them has are fitted to the whole map, no room kept for a legend', async ({
	page,
}) => {
	await page.goto(`${EXAMPLE}/suite/?unmeasured`);
	await atRest(page);
	// The square lies from 0 to 19 each way: its middle is the map's, nothing covering a side.
	expect((await drawn(page))!.camera.x).toBeCloseTo(9.5, 1);
});
