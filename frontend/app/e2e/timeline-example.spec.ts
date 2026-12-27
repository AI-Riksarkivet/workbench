/**
 * `@workbench/timeline` in an app that is not the workbench (`frontend/examples/timeline`): static files, with no server
 * and no service of anyone's. One page only shows two recordings, one draws and changes marks, and one shows a film.
 */
import type { Locator, Page } from '@playwright/test';
import { scrollsWhileMoved } from './hand';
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
	const card = page.getByTestId('mark-card');
	await expect(card).toContainText('The ferry leaves');
	const foot = await card.boundingBox();
	expect((foot?.y ?? Infinity) + (foot?.height ?? 0)).toBeLessThan(horn.y - 12);
	await expect(stripOf(page)).toHaveCSS('cursor', 'pointer');
	await page.mouse.click(horn.x, horn.y);
	await expect(markOf(page, 'The ferry leaves')).toHaveAttribute('aria-pressed', 'true');
	await expect(now).toHaveText(/^(8\.99|9\.0\d) s: The ferry leaves$/);
	// Another recording under a still pointer: its mark of the same row is not pointed at.
	const stroke = await placeOf(page, 3, 'Bell');
	await page.mouse.move(stroke.x, stroke.y);
	await expect(page.getByTestId('mark-card')).toContainText('Bell, second stroke');
	const byKey = (name: string) =>
		page.getByRole('button', { name }).evaluate((el: HTMLElement) => el.click());
	await byKey('Evening');
	await expect(line.getByTestId('mark-name')).toHaveText(['Bell', 'Gull', 'Horn']);
	await expect(page.getByTestId('mark-card')).toHaveCount(0);
	await byKey('Morning');
	await expect(line.getByTestId('mark-name')).toHaveCount(5);
	await ready(page);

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
	// A mark chosen in the list is brought into view whole, as far out as that takes.
	await markOf(page, 'The ferry leaves').click();
	await expect.poll(async () => (await viewOf(page)).from).toBeCloseTo(8.36, 1);
	await stripOf(page).press('0');
	await expect.poll(async () => (await viewOf(page)).from).toBe(0);
	await markOf(page, 'A long call').click();
	await expect(now).toHaveText('6.50 s: A long call');
	await stripOf(page).press('p');
	await expect(markOf(page, 'Two short calls')).toHaveAttribute('aria-pressed', 'true');
	await expect(now).toHaveText(/^4\.60 s/);

	// The spectrogram hidden and shown by its keys alone: the focus stays where the other button is.
	const press = async (from: string, to: string) => {
		await line.getByRole('button', { name: from }).press('Enter');
		await expect(line.getByRole('button', { name: to })).toBeFocused();
	};
	await press('Hide the spectrogram', 'Show the spectrogram');
	await press('Show the spectrogram', 'Hide the spectrogram');
});

test('an answer that comes after another recording was asked for is not that one’s, and what failed is said and asked for again', async ({
	page,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(503, /evening-waveform/, 'the test refuses the evening’s waveform');
	consoleGuard.allowRefusal('ERR_FAILED', /evening\.flac/, 'the test cuts the evening’s sound off');
	const [morning, evening] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	// Its own fetch tells nobody it was given up, as an app's may not; the page says when the morning's body has been read
	// and all that follows from it done.
	await page.addInitScript(() => {
		window.fetch = new Proxy(window.fetch, {
			apply: async (real, self, [input, init]: Parameters<typeof fetch>) => {
				const answer: Response = await Reflect.apply(real, self, [
					input,
					{ ...init, signal: null },
				]);
				if (!answer.url.endsWith('morning-waveform.arrow')) return answer;
				const body = await answer.arrayBuffer();
				answer.arrayBuffer = () => {
					setTimeout(() => (document.documentElement.dataset['late'] = 'read'));
					return Promise.resolve(body);
				};
				return answer;
			},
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
	morning.resolve();
	await expect(page.locator('html')).toHaveAttribute('data-late', 'read');
	await expect(line).toContainText('Reading the waveform…');
	await expect(line.getByTestId('mark-name')).toHaveCount(0);
	const { height } = (await stripOf(page).boundingBox()) ?? {};

	evening.resolve();
	await expect(line).toContainText('The waveform could not be read: the server answered 503');
	await page.unroute('**/evening-waveform.arrow');
	const again = alert.getByRole('button', { name: 'Try again' });
	await again.click();
	await ready(page);
	await expect(line.getByTestId('mark-name')).toHaveText(['Bell', 'Gull', 'Horn']);
	// Its marks came where their lanes stood. Its sound did not: Play plays nothing, and it is said still.
	expect((await stripOf(page).boundingBox())?.height).toBe(height);
	await expect(alert).toContainText('The recording could not be played.');
	await line.getByRole('button', { name: 'Play', exact: true }).click();
	await expect(line.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	await page.unroute('**/evening.flac');
	await again.press('Enter');
	await expect(alert).toHaveCount(0);
	await expect(stripOf(page)).toBeFocused();

	// A tile the server fails on is said, and asked for again when the reader asks.
	consoleGuard.allowRefusal(500, /morning-spectrogram-/, 'the test refuses the morning’s tiles');
	await page.route('**/morning-spectrogram-*.arrow', (route) => route.fulfill({ status: 500 }));
	await page.getByRole('button', { name: 'Morning' }).click();
	const part = line.getByText('Part of the spectrogram could not be read: the server answered 500');
	await expect(part).toBeVisible();
	await page.unroute('**/morning-spectrogram-*.arrow');
	// By its key, the focus goes to the strip, where the button it was on is gone.
	await line.getByRole('button', { name: 'Try again' }).press('Enter');
	await expect(part).toHaveCount(0);
	await expect(stripOf(page)).toBeFocused();
	await expect(stripOf(page)).toHaveAttribute('data-spectrogram', 'drawn');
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
	const over = async (seconds: number, lane: string, cursor: string) => {
		const { x, y } = await at(seconds, lane);
		await page.mouse.move(x, y);
		await expect(stripOf(page)).toHaveCSS('cursor', cursor);
	};
	await over(12.4, 'Horn', 'grab');
	await over(11.4, 'Horn', 'ew-resize');
	// One not selected is taken by the same press.
	await over(9, 'Horn', 'grab');
	await over(8.5, 'Horn', 'ew-resize');

	// Its end past its start: as short as can still be taken, and so taken again.
	await drag(page, await at(13.4, 'Horn'), await at(3, 'Horn'));
	await expect.poll(async () => (await timesOf(page, 'Horn 2'))[1]).toBeLessThan(11.5);
	await drag(page, await at((await timesOf(page, 'Horn 2'))[1] ?? 0, 'Horn'), await at(13, 'Horn'));
	await expect.poll(() => timesOf(page, 'Horn 2')).toEqual(near([11.4, 13]));
	// Closer, and its start held past the strip's by a hand that is never still: the view goes along.
	for (let i = 0; i < 4; i += 1) await stripOf(page).press('+');
	for (const pressed of ['false', 'true']) {
		await markOf(page, 'Horn 2').click();
		await expect(markOf(page, 'Horn 2')).toHaveAttribute('aria-pressed', pressed);
	}
	await expect.poll(async () => (await viewOf(page)).from).toBeGreaterThan(10);
	const box = await stripOf(page).boundingBox();
	const start = await at(11.4, 'Horn');
	const left = (await viewOf(page)).from;
	await drag(page, start, { x: (box?.x ?? 0) - 60, y: start.y }, () =>
		scrollsWhileMoved(page, { x: (box?.x ?? 0) - 60, y: start.y }, async () =>
			expect((await viewOf(page)).from).toBeLessThan(left - 0.5),
		),
	);
	const [begins = 0] = await timesOf(page, 'Horn 2');
	expect(begins).toBeCloseTo((await viewOf(page)).from, 1);
	await stripOf(page).press('0');
	await expect.poll(async () => (await viewOf(page)).from).toBe(0);
	const opening = await at(0);
	await page.mouse.click(opening.x, opening.y);
	await expect(line.getByTestId('clock')).toHaveText(/^0:00/);

	// Given up, and then gone from the table by another hand while it is held.
	const before = await page.getByRole('list', { name: 'Marks' }).textContent();
	await drag(page, await at(5, 'Gull'), await at(2, 'Gull'), () => page.keyboard.press('Escape'));
	expect(await page.getByRole('list', { name: 'Marks' }).textContent()).toBe(before);
	// A press the browser takes away, as for a gesture of its own, is given up too.
	await drag(page, await at(5, 'Gull'), await at(2, 'Gull'), () =>
		stripOf(page).dispatchEvent('pointercancel', { pointerId: 1 }),
	);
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
	// A key that can change nothing says why.
	for (const way of ['Shift+ArrowRight', 'Shift+ArrowRight', '[']) await stripOf(page).press(way);
	await expect(page.getByRole('status').filter({ hasText: 'cannot start here' })).toBeVisible();
	await stripOf(page).press('Delete');
	await expect(markOf(page, 'Bell 3')).toHaveCount(0);

	// A press that wavers by less than 4 pixels draws nothing. On the waveform it moves the playhead and the mark selected
	// stays so; on a lane beside every mark none is.
	const list = page.getByRole('list', { name: 'Marks' }).getByRole('button');
	const rows = await list.count();
	const bell = markOf(page, 'Bell, first stroke');
	await bell.click();
	await page.getByRole('button', { name: 'Mark a gull' }).click();
	const spot = await at(13);
	await drag(page, spot, { x: spot.x + 3, y: spot.y });
	await expect(line.getByTestId('clock')).toHaveText(/^0:13/);
	await expect(list).toHaveCount(rows);
	await expect(bell).toHaveAttribute('aria-pressed', 'true');
	await page.getByRole('button', { name: 'Mark a gull' }).click();
	const beside = await at(12, 'Gull');
	await page.mouse.click(beside.x, beside.y);
	await expect(bell).toHaveAttribute('aria-pressed', 'false');

	// A selection the page declines takes no mark: it stays where it is under the drag, and after.
	await page.getByRole('button', { name: 'Lock the marks' }).click();
	const call = line.getByTestId('mark-name').filter({ hasText: 'Gull' });
	const stood = await call.boundingBox();
	await drag(page, await at(6.8, 'Gull'), await at(3, 'Gull'), async () =>
		expect(await call.boundingBox()).toEqual(stood),
	);
	expect(await timesOf(page, 'A long call')).toEqual([6.5, 7.2]);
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
	// On its last frame, Play starts over.
	await page.getByRole('slider', { name: /^Seek/ }).press('End');
	await expect(now).toHaveText('Frame 149');
	await page.getByRole('button', { name: 'Play', exact: true }).click();
	await expect(now).toHaveText(/^Frame [1-9]\d?$/);
});

test('another film stands still until it is played, and nothing begun on the one before is drawn on it', async ({
	page,
}) => {
	await page.goto(`${EXAMPLE}/film.html`);
	const picture = page.getByTestId('video-frame');
	const line = page.getByTestId('timeline');
	const names = line.getByTestId('mark-name');
	const now = page.getByTestId('now');
	const shown = async (marks: string[]) => {
		await expect(names).toHaveText(marks);
		await expect(picture).toHaveAttribute('data-path', 'decoded');
		await ready(page);
	};
	const out = ['Bell', 'Bell', 'Gull'];
	const back = ['Gull', 'Horn'];
	/** Pressed without the pointer, which may be holding something. */
	const turnTo = (name: string) =>
		page.getByRole('button', { name }).evaluate((el: HTMLElement) => el.click());
	await shown(out);

	// The page's own button moves it a frame on from where the page itself sent it, which it is told of.
	await page.getByRole('button', { name: 'First mark' }).click();
	await expect(line.getByTestId('clock')).toHaveText(/^0:00\.80/);
	await page.getByRole('button', { name: 'Next frame' }).click();
	await expect(now).toHaveText('Frame 21');

	// A stretch held, and one begun with a key, when the other film comes.
	const [from, to] = [await placeOf(page, 1), await placeOf(page, 3)];
	await drag(page, from, to, async () => {
		await turnTo('The way back');
		await shown(back);
	});
	await stripOf(page).press('[');
	const begun = page.getByRole('status').filter({ hasText: 'A mark starts at' });
	await expect(begun).toBeVisible();
	await turnTo('The way out');
	await shown(out);
	await expect(begun).toHaveCount(0);
	await stripOf(page).press('Shift+ArrowRight');
	await expect(now).toHaveText('Frame 25');
	await stripOf(page).press(']');
	await expect(names).toHaveText(out);

	// Playing, and then the other: it waits on its first frame for the reader.
	await stripOf(page).press('Space');
	await expect(now).toHaveText(/^Frame ([3-9]\d)/);
	await turnTo('The way back');
	await shown(back);
	await expect(line.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
	await expect(now).toHaveText('Frame 0');
});
