/**
 * `@workbench/image` in an app that is not the workbench (`frontend/examples/image`): static files, with no server and no
 * service of anyone's. One page draws and changes labels, the other shows two pictures and no more.
 */
import type { Locator, Page, Request, Route } from '@playwright/test';
import { IMAGE_EXAMPLE_PORT } from './ports';
import { expect, test } from './session';

const EXAMPLE = `http://localhost:${IMAGE_EXAMPLE_PORT}`;

interface Spot {
	x: number;
	y: number;
}

/** Where the picture's pixel (`x`, `y`) is on the page, once its view stands still: the name chips are placed by the
 *  view, each 10 pixels above its label's top left, which of two of them is given in the picture's pixels (`by`). */
async function pictureAt(region: Locator, by: readonly [Spot, Spot]): Promise<(at: Spot) => Spot> {
	const chips = region.getByTestId('name-chip');
	const corners = () =>
		chips.evaluateAll((all) =>
			all.map((chip) => {
				const { left, bottom } = chip.getBoundingClientRect();
				return { row: Number((chip as HTMLElement).dataset['row']), x: left, y: bottom + 10 };
			}),
		);
	let last = '';
	await expect
		.poll(async () => {
			const was = last;
			last = JSON.stringify(await corners());
			return last !== '[]' && last === was;
		})
		.toBe(true);
	const placed = new Map((await corners()).map(({ row, ...at }) => [row, at]));
	const [a, b] = [placed.get(0), placed.get(1)];
	if (!a || !b) throw new Error('the first two labels have no name on the picture');
	const zoom = (b.x - a.x) / (by[1].x - by[0].x);
	return ({ x, y }) => ({ x: a.x + (x - by[0].x) * zoom, y: a.y + (y - by[0].y) * zoom });
}

/** The colour the page shows at `at`, as red, green and blue. */
async function colourAt(page: Page, { x, y }: Spot): Promise<number[]> {
	const png = await page.screenshot({
		clip: { x: Math.round(x), y: Math.round(y), width: 1, height: 1 },
	});
	return page.evaluate(
		async (bytes) => {
			const bitmap = await createImageBitmap(
				new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
			);
			const context = new OffscreenCanvas(1, 1).getContext('2d')!;
			context.drawImage(bitmap, 0, 0);
			return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
		},
		[...png],
	);
}

/** A label's red edge is drawn at `at`: over the sea, which has more blue than red. */
const redAt = (page: Page, at: Spot): Promise<boolean> =>
	colourAt(page, at).then(([red = 0, , blue = 0]) => red > blue + 40);

/** A press at `from` let go at `to`. */
async function drag(page: Page, from: Spot, to: Spot): Promise<void> {
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.mouse.up();
}

test('two pictures show their labels, say the one pointed at, go on doing so once zoomed, and share nothing', async ({
	page,
}) => {
	await page.goto(`${EXAMPLE}/look.html`);
	const [morning, evening] = [
		page.getByRole('region', { name: 'Morning' }),
		page.getByRole('region', { name: 'Evening' }),
	];
	const houses = [
		{ x: 30, y: 215 },
		{ x: 170, y: 165 },
	] as const;
	const boats = [
		{ x: 180, y: 484 },
		{ x: 820, y: 426 },
	] as const;
	const card = (of: Locator) => of.getByTestId('label-card');
	const press = (of: Locator, name: string) => of.getByRole('button', { name, exact: true });

	const early = await pictureAt(morning, houses);
	await expect.poll(() => redAt(page, early({ x: 640, y: 460 }))).toBe(true);
	const heron = early({ x: 720, y: 530 });
	await page.mouse.move(heron.x, heron.y);
	await expect(card(morning)).toHaveText(/Heron\s*Boat/);
	// Pointed at it keeps its kind's colour; the highlight's is the one selected's.
	expect(await redAt(page, early({ x: 640, y: 460 }))).toBe(true);
	await page.mouse.click(heron.x, heron.y);
	await expect(press(morning, 'Heron')).toHaveAttribute('aria-pressed', 'true');
	await expect.poll(() => redAt(page, early({ x: 640, y: 460 }))).toBe(false);

	// The other picture, handed over as bytes, holds another Heron, elsewhere.
	const late = await pictureAt(evening, boats);
	await expect(press(evening, 'Heron')).toHaveAttribute('aria-pressed', 'false');
	const skua = late({ x: 900, y: 550 });
	await page.mouse.move(skua.x, skua.y);
	await expect(card(evening)).toHaveText(/Skua\s*Boat/);
	await expect(card(morning)).toHaveCount(0);

	// Closer, the same label is where the picture has moved it to, and the other picture has not moved.
	await morning.getByRole('button', { name: 'Zoom in' }).click();
	const closer = await pictureAt(morning, houses);
	const office = closer({ x: 225, y: 350 });
	expect(
		Math.hypot(office.x - early({ x: 225, y: 350 }).x, office.y - early({ x: 225, y: 350 }).y),
	).toBeGreaterThan(5);
	await page.mouse.move(office.x, office.y);
	await expect(card(morning)).toHaveText(/Harbour office\s*House/);
	expect((await pictureAt(evening, boats))({ x: 900, y: 550 })).toEqual(skua);
});

test('a viewer handed another picture and its labels shows those, and the ones before are gone from it', async ({
	page,
}) => {
	// On a device whose largest texture is narrower than the pictures, a smaller one is drawn of each, which it says beside
	// its zoom controls.
	await page.addInitScript(() =>
		Object.defineProperty(GPUSupportedLimits.prototype, 'maxTextureDimension2D', { value: 1024 }),
	);
	await page.goto(`${EXAMPLE}/look.html`);
	const [morning, evening] = [
		page.getByRole('region', { name: 'Morning' }),
		page.getByRole('region', { name: 'Evening' }),
	];
	const smaller = await morning.getByText('Shown at 1024 × 682 of 1200 × 800 pixels').boundingBox();
	const zoom = await morning.getByRole('toolbar', { name: 'Zoom' }).boundingBox();
	expect(smaller!.x + smaller!.width).toBeLessThan(zoom!.x);
	expect(smaller!.y + smaller!.height).toBeGreaterThan(zoom!.y);
	const press = (of: Locator, name: string) => of.getByRole('button', { name, exact: true });
	const card = page.getByTestId('label-card');
	const early = await pictureAt(morning, [
		{ x: 30, y: 215 },
		{ x: 170, y: 165 },
	]);
	const old = { edge: early({ x: 640, y: 460 }), middle: early({ x: 720, y: 530 }) };
	await expect.poll(() => redAt(page, old.edge)).toBe(true);

	await page.getByRole('button', { name: 'Change places' }).click();
	const late = await pictureAt(evening, [
		{ x: 180, y: 484 },
		{ x: 820, y: 426 },
	]);
	// The evening is where the morning was.
	expect(Math.abs(late({ x: 640, y: 460 }).x - old.edge.x)).toBeLessThan(1);
	await expect.poll(() => redAt(page, late({ x: 180, y: 600 }))).toBe(true);
	await expect.poll(() => redAt(page, old.edge)).toBe(false);
	const skua = late({ x: 900, y: 550 });
	await page.mouse.move(skua.x, skua.y);
	await expect(card).toHaveText(/Skua\s*Boat/);

	// A press where the morning's Heron was is one beside every label here, and chooses nothing of the morning's either.
	await page.mouse.click(skua.x, skua.y);
	await expect(press(evening, 'Skua')).toHaveAttribute('aria-pressed', 'true');
	await page.mouse.click(old.middle.x, old.middle.y);
	await expect(press(evening, 'Skua')).toHaveAttribute('aria-pressed', 'false');
	await expect(card).toHaveCount(0);
	await expect(press(morning, 'Heron')).toHaveAttribute('aria-pressed', 'false');

	// The morning's labels are over its picture on the other side.
	const moved = await pictureAt(morning, [
		{ x: 30, y: 215 },
		{ x: 170, y: 165 },
	]);
	const heron = moved({ x: 720, y: 530 });
	await page.mouse.move(heron.x, heron.y);
	await expect(card).toHaveText(/Heron\s*Boat/);
});

test('a box is drawn on the picture, resized by its corner, let go for another label, and removed', async ({
	page,
}) => {
	await page.goto(EXAMPLE);
	const picture = page.getByRole('region', { name: 'Picture' });
	const list = page.getByRole('complementary', { name: 'Labels' });
	const boat = list.getByRole('button', { name: /^Boat 3/ });
	/** The size the list says of it, which a drag puts within a pixel or two of what was asked. */
	const size = async (): Promise<number[]> =>
		((await boat.textContent()) ?? '')
			.match(/(\d+) × (\d+)/)!
			.slice(1)
			.map(Number);

	const at = await pictureAt(picture, [
		{ x: 30, y: 215 },
		{ x: 170, y: 165 },
	]);
	await page.getByRole('button', { name: 'Draw a boat' }).click();
	await drag(page, at({ x: 200, y: 560 }), at({ x: 420, y: 700 }));
	await expect(boat).toHaveAttribute('aria-pressed', 'true');
	const [width = 0, height = 0] = await size();
	expect(Math.abs(width - 220) + Math.abs(height - 140)).toBeLessThan(6);
	await drag(page, at({ x: 420, y: 700 }), at({ x: 500, y: 740 }));
	await expect.poll(async () => (await size())[0]).toBeGreaterThan(width + 70);
	expect((await size())[1]).toBeGreaterThan(height + 30);

	const heron = at({ x: 720, y: 530 });
	await page.mouse.click(heron.x, heron.y);
	await expect(list.getByRole('button', { name: /^Heron/ })).toHaveAttribute(
		'aria-pressed',
		'true',
	);
	// No more the one selected, it is drawn in its kind's colour.
	await expect.poll(() => redAt(page, at({ x: 200, y: 600 }))).toBe(true);

	// Removed while its corner is held: the row it had is the Tern's by the release, which is not given its size.
	const corner = at({ x: 830, y: 551 });
	await page.mouse.move(corner.x, corner.y);
	await page.mouse.down();
	await page.mouse.move(corner.x + 40, corner.y + 40, { steps: 4 });
	await page.keyboard.press('Delete');
	await page.mouse.up();
	await expect(list.getByRole('button', { name: /^Heron/ })).toHaveCount(0);
	await expect(list.getByRole('button', { name: /^Tern/ })).toHaveText(/230 × 212$/);

	await boat.click();
	await list.getByRole('button', { name: 'Remove Boat 3' }).click();
	await expect(boat).toHaveCount(0);
	await expect.poll(() => redAt(page, at({ x: 200, y: 600 }))).toBe(false);

	// Closer, so that a thin box on the screen is fewer pixels of the picture. A press whose hand slipped draws nothing,
	// and the tool is still held.
	for (let i = 0; i < 4; i += 1) await picture.getByRole('button', { name: 'Zoom in' }).click();
	const stage = (await picture.boundingBox())!;
	const middle = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
	await page.getByRole('button', { name: 'Draw a boat' }).click();
	await drag(page, middle, { x: middle.x + 1, y: middle.y + 40 });
	await drag(page, middle, { x: middle.x + 4, y: middle.y + 40 });
	await expect(list.getByRole('button', { name: /^Boat 2/ })).toHaveText(/ [23] × \d\d$/);
});

test('a picture that does not come is said so, with no labels over the one before it, and Try again brings both', async ({
	page,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(403, /\/morning\.png$/, 'the test has the server refuse the picture');
	const [first, refused] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const asked: Request[] = [];
	const refuse = async (route: Route) => {
		await refused.promise;
		await route.fulfill({
			status: 403,
			contentType: 'application/problem+json',
			body: JSON.stringify({ detail: 'The harbour is closed today' }),
		});
	};
	const [morning, evening] = [
		page.getByRole('region', { name: 'Morning' }),
		page.getByRole('region', { name: 'Evening' }),
	];
	const houses = [
		{ x: 30, y: 215 },
		{ x: 170, y: 165 },
	] as const;
	const boats = [
		{ x: 180, y: 484 },
		{ x: 820, y: 426 },
	] as const;
	await page.goto(`${EXAMPLE}/look.html`);
	const right = await pictureAt(evening, boats);
	await expect.poll(() => redAt(page, right({ x: 180, y: 600 }))).toBe(true);
	// The first ask of this side is answered late, the other side's between them at once, and the last is refused.
	await page.route('**/morning.png', async (route) => {
		const nth = asked.push(route.request());
		if (nth > 2) return refuse(route);
		if (nth === 1) await first.promise;
		await route.continue();
	});
	const change = page.getByRole('button', { name: 'Change places' });
	for (const asks of [1, 2, 3]) {
		await change.click();
		await expect.poll(() => asked.length).toBe(asks);
	}

	// The other side has changed; this one waits, the evening still in it, under neither day's labels.
	await pictureAt(evening, boats);
	const tern = right({ x: 900, y: 570 });
	expect(await redAt(page, tern)).toBe(false);
	expect(await redAt(page, right({ x: 180, y: 600 }))).toBe(false);
	await expect(morning.getByTestId('name-chip')).toHaveCount(0);

	// The answer to the ask before the last brings neither its picture nor its labels.
	const answered = page.waitForEvent('requestfinished', (request) => request === asked[0]);
	first.resolve();
	await answered;
	await page.evaluate(
		() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
	);
	await expect(morning.getByTestId('name-chip')).toHaveCount(0);

	// The zoom controls make way for what is said of it, and the stage takes the focus one of them had.
	await morning.getByRole('button', { name: 'Zoom in' }).focus();
	refused.resolve();
	const said = morning.getByRole('alert');
	await expect(said).toContainText('The picture could not be loaded.');
	await expect(said).toContainText('The harbour is closed today');
	await expect(morning.getByTestId('name-chip')).toHaveCount(0);
	await expect(morning.getByRole('toolbar', { name: 'Zoom' })).toHaveCount(0);
	await expect(morning.getByRole('group', { name: 'Morning' })).toBeFocused();

	await page.unroute('**/morning.png');
	await said.getByRole('button', { name: 'Try again' }).press('Enter');
	await expect(morning.getByRole('group', { name: 'Morning' })).toBeFocused();
	await pictureAt(morning, houses);
	await expect(said).toHaveCount(0);
	await expect(morning.getByRole('toolbar', { name: 'Zoom' })).toBeVisible();
	await expect.poll(() => redAt(page, tern)).toBe(true);

	await page.route('**/morning.png', refuse);
	await page.goto(EXAMPLE);
	await expect(page.getByRole('region', { name: 'Picture' }).getByRole('alert')).toContainText(
		'The picture could not be loaded.',
	);
});

test('the picture is worked by its keys and panned: a box under way is given up, a polygon taken back a corner and closed, a label removed, and none is dragged shut', async ({
	page,
}) => {
	await page.goto(EXAMPLE);
	const picture = page.getByRole('region', { name: 'Picture' });
	const label = page.getByRole('complementary', { name: 'Labels' }).getByRole('button');
	/** The list's row of a label, which ends in its size, and not the button that removes it. */
	const row = (name: string) => label.filter({ hasText: new RegExp(`${name}.*×`) });
	const tool = (name: string) => page.getByRole('button', { name, exact: true });
	const at = await pictureAt(picture, [
		{ x: 30, y: 215 },
		{ x: 170, y: 165 },
	]);

	const [from, to] = [at({ x: 200, y: 560 }), at({ x: 420, y: 700 })];
	await tool('Draw a boat').click();
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.keyboard.press('Escape');
	await page.mouse.up();
	await expect(tool('Draw a boat')).toHaveAttribute('aria-pressed', 'true');
	await expect(label).toHaveCount(5);
	// Drawn whole, and then its corner dragged onto the one across.
	await drag(page, from, to);
	await expect(row('Boat 3')).toHaveAttribute('aria-pressed', 'true');
	await drag(page, to, from);
	await expect(row('Boat 3')).toHaveText(/ [34] × [34]$/);

	await tool('Draw a quay').click();
	for (const corner of [
		{ x: 200, y: 560 },
		{ x: 400, y: 560 },
		{ x: 400, y: 700 },
		{ x: 600, y: 700 },
	])
		await page.mouse.click(at(corner).x, at(corner).y);
	await page.keyboard.press('Backspace');
	await page.keyboard.press('Enter');
	const quay = row('Quay 2');
	await expect(quay).toHaveAttribute('aria-pressed', 'true');
	await expect(quay).toHaveText(/(199|200|201) × (139|140|141)/);
	await page.keyboard.press('Delete');
	await expect(label).toHaveCount(6);

	// From the keyboard alone: closer, then along.
	const view = () =>
		picture
			.getByTestId('name-chips')
			.evaluate((el) =>
				['--px', '--py'].map((of) => Math.round(Number.parseFloat(el.style.getPropertyValue(of)))),
			);
	await page.getByRole('link', { name: 'Only look' }).focus();
	await page.keyboard.press('Tab');
	for (let i = 0; i < 3; i += 1) await page.keyboard.press('+');
	const [left = 0, top = 0] = await view();
	await page.keyboard.press('ArrowRight');
	await expect.poll(view).toEqual([left - 48, top]);
	// The picture reaches past every edge now, and the ring round the stage in use is seen over it.
	const box = (await picture.getByTestId('image-stage').boundingBox())!;
	const edge = { x: box.x + 1, y: box.y + box.height / 2 };
	const ringed = await colourAt(page, edge);
	await tool('Pan').click();
	expect(await colourAt(page, edge)).not.toEqual(ringed);
	await drag(page, { x: 500, y: 500 }, { x: 440, y: 470 });
	await expect.poll(view).toEqual([left - 108, top - 30]);

	const [out, closer] = [
		picture.getByRole('button', { name: 'Zoom out' }),
		picture.getByRole('button', { name: 'Zoom in' }),
	];
	await out.focus();
	for (let i = 0; i < 20; i += 1) await page.keyboard.press('Enter');
	await expect(out).toHaveAttribute('aria-disabled', 'true');
	await expect(out).toBeFocused();
	for (let i = 0; i < 32; i += 1) await page.keyboard.press('+');
	await expect(closer).toHaveAttribute('aria-disabled', 'true');
	await expect(out).not.toHaveAttribute('aria-disabled');
});
