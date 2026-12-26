/**
 * `@workbench/timeline` in an app that is not the workbench (`frontend/examples/timeline`): static files, with no server
 * and no service of anyone's. One page only shows two recordings, one draws and changes marks, and one shows a film.
 */
import type { Locator, Page } from '@playwright/test';
import { TIMELINE_EXAMPLE_PORT } from './ports';
import { expect, test } from './session';

const EXAMPLE = `http://localhost:${TIMELINE_EXAMPLE_PORT}`;
/** The recordings' samples a second. */
const RATE = 16_000;

const stripOf = (page: Page): Locator => page.getByTestId('time-strip');
const ready = (page: Page) => expect(stripOf(page)).toHaveAttribute('data-ready', 'true');
const viewOf = (page: Page) =>
	stripOf(page).evaluate((el) => ({
		from: Number((el as HTMLElement).dataset['from']),
		pixel: Number((el as HTMLElement).dataset['pixelSeconds']),
	}));

/** Where `seconds` is on the page, on the lane named `lane` or, without one, on the waveform. */
async function placeOf(page: Page, seconds: number, lane?: string) {
	const [box, { from, pixel }] = await Promise.all([stripOf(page).boundingBox(), viewOf(page)]);
	const row = lane
		? await page.getByTestId('strip-gutter').getByTitle(lane, { exact: true }).boundingBox()
		: null;
	if (!box || (lane && !row)) throw new Error('the time line is not drawn');
	return { x: box.x + (seconds - from) / pixel, y: row ? row.y + row.height / 2 : box.y + 50 };
}

async function drag(
	page: Page,
	from: { x: number; y: number },
	to: { x: number; y: number },
	held?: () => Promise<void>,
): Promise<void> {
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await held?.();
	await page.mouse.up();
}

const markOf = (page: Page, name: string): Locator =>
	page.getByRole('list', { name: 'Marks' }).getByRole('button', { name });
/** The start and the end the list says of a mark, in seconds. */
const timesOf = async (page: Page, name: string): Promise<number[]> =>
	((await markOf(page, name).textContent()) ?? '').match(/\d+\.\d\d/g)?.map(Number) ?? [];

test('a recording is played, scrolled, zoomed until a sample is seen, and its marks are pointed at and pressed', async ({
	page,
}) => {
	await page.goto(`${EXAMPLE}/look.html`);
	await ready(page);
	const now = page.getByTestId('now');
	const line = page.getByTestId('timeline');

	// Pointed at: said beside the pointer and lit in the page's list. Pressed: selected, and the playhead is there.
	const horn = await placeOf(page, 9, 'Horn');
	await page.mouse.move(horn.x, horn.y);
	await expect(page.getByTestId('mark-card')).toContainText('The ferry leaves');
	await page.mouse.click(horn.x, horn.y);
	await expect(markOf(page, 'The ferry leaves')).toHaveAttribute('aria-pressed', 'true');
	await expect(now).toHaveText(/^(8\.99|9\.0\d) s: The ferry leaves$/);
	await page.mouse.move(horn.x, 900);
	await expect(page.getByTestId('mark-card')).toHaveCount(0);

	// The page's own list sends the playhead to a mark's first sample.
	await markOf(page, 'A long call').click();
	await expect(now).toHaveText('6.50 s: A long call');
	await stripOf(page).press('Space');
	await expect(line.getByRole('button', { name: 'Pause' })).toBeVisible();
	await expect(now).toHaveText(/^(6\.[6-9]|7\.)/);
	await stripOf(page).press('Space');
	await expect(line.getByRole('button', { name: 'Play', exact: true })).toBeVisible();

	// Closer until one sample is 24 pixels wide, which the button says; then along.
	const closer = line.getByRole('button', { name: 'Zoom in on the time line' });
	await expect(line.getByRole('button', { name: 'Show the whole time line' })).toHaveAttribute(
		'aria-disabled',
		'true',
	);
	await stripOf(page).press('ArrowRight');
	for (let i = 0; i < 30; i += 1) await stripOf(page).press('+');
	await expect(closer).toHaveAccessibleName(/closest zoom/);
	const { from, pixel } = await viewOf(page);
	expect(1 / RATE / pixel).toBeCloseTo(24, 1);
	await stripOf(page).hover({ position: { x: 300, y: 40 } });
	await page.mouse.wheel(0, 240);
	await expect.poll(async () => (await viewOf(page)).from - from).toBeCloseTo(10 / RATE, 5);
	await stripOf(page).press('0');
	await expect.poll(async () => (await viewOf(page)).from).toBe(0);
	await stripOf(page).press('p');
	await expect(markOf(page, 'Two short calls')).toHaveAttribute('aria-pressed', 'true');
	await expect(now).toHaveText(/^4\.60 s/);
});

test('an answer that comes after another recording was asked for is not that one’s, and what failed is said and asked for again', async ({
	page,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(503, /evening-waveform/, 'the test refuses the evening’s waveform');
	consoleGuard.allowRefusal('ERR_FAILED', /evening\.flac/, 'the test cuts the evening’s sound off');
	const [morning, evening] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	// Its own fetch tells nobody it was given up, as an app's may not.
	await page.addInitScript(() => {
		window.fetch = new Proxy(window.fetch, {
			apply: (real, self, [input, init]: Parameters<typeof fetch>) =>
				Reflect.apply(real, self, [input, { ...init, signal: null }]),
		});
	});
	await page.route('**/morning-waveform.arrow', async (route) => {
		await morning.promise;
		await route.continue();
	});
	await page.route('**/evening-waveform.arrow', async (route) => {
		await evening.promise;
		await route.fulfill({ status: 503 });
	});
	await page.route('**/evening.flac', (route) => route.abort());
	await page.goto(`${EXAMPLE}/look.html`);
	const line = page.getByTestId('timeline');
	await expect(line).toContainText('Reading the waveform…');
	// The morning's sound is here, and so are its marks.
	await expect(line.getByTestId('mark-name')).toHaveText(['Bell', 'Bell', 'Gull', 'Gull', 'Horn']);

	await page.getByRole('button', { name: 'Evening' }).click();
	const alert = line.getByRole('alert');
	await expect(alert).toContainText('The recording could not be played.');
	await expect(line.getByTestId('mark-name')).toHaveCount(0);
	const late = page.waitForEvent('requestfinished', (r) =>
		r.url().endsWith('morning-waveform.arrow'),
	);
	morning.resolve();
	await late;
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
	);
	await expect(line).toContainText('Reading the waveform…');
	await expect(line.getByTestId('mark-name')).toHaveCount(0);

	evening.resolve();
	await expect(line).toContainText('The waveform could not be read: the server answered 503');
	await page.unroute('**/evening-waveform.arrow');
	await page.unroute('**/evening.flac');
	await alert.getByRole('button', { name: 'Try again' }).click();
	await ready(page);
	await expect(line.getByTestId('mark-name')).toHaveText(['Horn', 'Gull', 'Bell']);
	await expect(alert).toHaveCount(0);
});

test('a mark is drawn, taken by its edge and by its body, given up with Escape, and one that went from the table while it was held changes no other', async ({
	page,
}) => {
	await page.goto(EXAMPLE);
	await ready(page);
	const line = page.getByTestId('timeline');
	const at = (seconds: number, lane?: string) => placeOf(page, seconds, lane);

	await page.getByRole('button', { name: 'Mark a horn' }).click();
	await drag(page, await at(12), await at(13));
	await expect(markOf(page, 'Horn 2')).toHaveAttribute('aria-pressed', 'true');
	const near = (seconds: number[]) => seconds.map((s) => expect.closeTo(s, 1));
	expect(await timesOf(page, 'Horn 2')).toEqual(near([12, 13]));

	// Its start near the ferry's end, which it takes; then the whole of it moved, as long as it was.
	await drag(page, await at(12, 'Horn'), await at(11.04, 'Horn'));
	await expect.poll(() => timesOf(page, 'Horn 2')).toEqual([11, ...near([13])]);
	await drag(page, await at(12, 'Horn'), await at(12.4, 'Horn'));
	await expect.poll(() => timesOf(page, 'Horn 2')).toEqual(near([11.4, 13.4]));

	// Given up, and then gone from the table by another hand while it is held.
	const before = await page.getByRole('list', { name: 'Marks' }).textContent();
	await drag(page, await at(5, 'Gull'), await at(2, 'Gull'), () => page.keyboard.press('Escape'));
	expect(await page.getByRole('list', { name: 'Marks' }).textContent()).toBe(before);
	await drag(page, await at(5, 'Gull'), await at(2, 'Gull'), () =>
		page
			.getByRole('button', { name: 'Remove Two short calls' })
			.evaluate((el: HTMLElement) => el.click()),
	);
	await expect(markOf(page, 'Two short calls')).toHaveCount(0);
	expect(await timesOf(page, 'A long call')).toEqual([6.5, 7.2]);

	// By the keys alone: a mark between two places of the playhead, its end moved, and removed.
	await page.getByRole('button', { name: 'Mark a bell' }).click();
	await stripOf(page).press('[');
	await expect(page.getByRole('status').filter({ hasText: 'A mark starts at' })).toBeVisible();
	await stripOf(page).press('Shift+ArrowRight');
	await expect(line.getByTestId('clock')).toHaveText(/^0:01/);
	await stripOf(page).press(']');
	await expect(markOf(page, 'Bell 3')).toHaveAttribute('aria-pressed', 'true');
	const [from = 0, to = 0] = await timesOf(page, 'Bell 3');
	expect(to - from).toBeCloseTo(1, 1);
	await stripOf(page).press('Delete');
	await expect(markOf(page, 'Bell 3')).toHaveCount(0);

	// A press with no drag draws nothing: it moves the playhead.
	await page.getByRole('button', { name: 'Mark a gull' }).click();
	const rows = await page.getByRole('list', { name: 'Marks' }).getByRole('button').count();
	const spot = await at(13);
	await page.mouse.click(spot.x, spot.y);
	await expect(page.getByRole('list', { name: 'Marks' }).getByRole('button')).toHaveCount(rows);
});

test('a film is shown frame by frame with its time line: a step, a mark pressed and a play move both', async ({
	page,
}) => {
	await page.goto(`${EXAMPLE}/film.html`);
	await ready(page);
	await expect(page.getByTestId('video-frame')).toHaveAttribute('data-path', 'decoded');
	const now = page.getByTestId('now');
	const stage = page.getByTestId('image-stage');
	const first = await stage.screenshot();
	for (const key of ['ArrowRight', 'ArrowRight', 'ArrowLeft']) await stripOf(page).press(key);
	await expect(now).toHaveText('Frame 1');
	const cue = await placeOf(page, 11.5 / 25, 'Cue');
	await page.mouse.click(cue.x - 3, cue.y);
	await expect(now).toHaveText('Frame 11');
	await expect.poll(async () => (await stage.screenshot()).equals(first)).toBe(false);
	await stripOf(page).press('Space');
	await expect(now).toHaveText(/^Frame (1[5-9]|[2-9]\d)/);
	await stripOf(page).press('Space');
	await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
});
