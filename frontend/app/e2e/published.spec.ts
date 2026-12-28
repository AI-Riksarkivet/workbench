import type { Locator, Page } from '@playwright/test';
import { answerBytes, likeTable, rowsOf, tablesOf } from './arrow-answer';
import { pixelAt } from './canvas-pixels';
import { asRecording, refusePlay, serveFilm } from './recording';
import { narrow } from './panel';
import { entered, expect, test, person, signIn } from './session';

// The labels published from a dataset, shown on its items in the Player. The publishes are the annotator's own, read by
// the viewer (`tests/labels_recording.py`), on the suite's letters (as pictures, a recording and a film) and memos (texts).

// The size of a small laptop's window, so a film, its strip and the list of its labels stand together.
test.use({ viewport: { width: 1440, height: 900 } });

/** The id of the publish made on the `day`th day of the recording. */
const publish = (day: number): string => `${String(day).padStart(12, '0')}70008000000000000000`;
const [OTHER, WORDS, FUTURE, FILMS, CALLS, SECOND, PAGES] = [1, 2, 3, 4, 5, 6, 7].map(publish) as [
	string,
	string,
	string,
	string,
	string,
	string,
	string,
];

/** The address of an item, with the labels of `publishes` shown on it. */
const at = (dataset: string, row: readonly string[], publishes: readonly string[] = []): string =>
	`/datasets/${encodeURIComponent(dataset)}?${new URLSearchParams([
		...row.map((value) => ['row', value]),
		['panel', 'player'],
		...publishes.map((id) => ['labels', id]),
	])}`;
const letter = (...publishes: string[]): string =>
	at('lake~acme$letters', ['letter-001', '0'], publishes);

const player = (page: Page): Locator => page.getByRole('region', { name: 'Player' });
const control = (page: Page): Locator =>
	player(page).getByRole('button', { name: /^Labels(, \d shown)?$/ });
const list = (page: Page): Locator => page.getByRole('dialog', { name: 'Published labels' });
const chips = (page: Page): Locator => player(page).getByTestId('name-chip');
const card = (page: Page): Locator => player(page).getByTestId('label-card');
const foot = (page: Page): Locator =>
	player(page).getByRole('region', { name: 'Labels of this item' });

/** Where the point (`x`, `y`) of the letter's page, 160 by 160, is on the screen: the page is in the middle of its stage
 *  over the 40 px its zoom's buttons take at the foot, at the size the zoom says. */
async function onPage(page: Page, x: number, y: number): Promise<[number, number]> {
	await entered(page);
	const stage = (await player(page).getByRole('img').boundingBox())!;
	const scale =
		Number.parseInt(
			await player(page)
				.getByText(/^\d+%$/)
				.innerText(),
		) / 100;
	return [
		stage.x + stage.width / 2 + (x - 80) * scale,
		stage.y + (stage.height - 40) / 2 + (y - 80) * scale,
	];
}

/** How far the inside of the ship's box, from (20, 20) to (80, 60), is from the page past it: its fill. */
const fillOf = async (page: Page): Promise<number> => {
	const [a, b] = [
		await pixelAt(page, ...(await onPage(page, 50, 40))),
		await pixelAt(page, ...(await onPage(page, 90, 40))),
	];
	return Math.max(...a.map((v, i) => Math.abs(v - b[i]!)));
};

/** How many labels the item open has, and the whole-item classes beside it, on the line the list is opened by. */
const line = (page: Page): Locator => foot(page).getByRole('button').first();

test('labels published from a picture are drawn where they were made, say what they are, and go again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(letter());
	await expect(player(page).getByRole('img')).toBeVisible();
	await expect(foot(page)).toHaveCount(0);

	await control(page).click();
	const pages = list(page).getByRole('checkbox', { name: 'Harbour pages' });
	await expect(pages).not.toBeChecked();
	await expect(pages).toHaveAccessibleDescription(/2026.* · 1 item$/);
	const later = list(page).getByRole('checkbox', { name: 'From the future' });
	await expect(later).toBeDisabled();
	await expect(later).toHaveAccessibleDescription(
		/Not shown: its labels are of format 99, which this version of the workbench cannot draw$/,
	);
	await pages.click();
	await page.keyboard.press('Escape');
	await expect(list(page)).toHaveCount(0);
	// The focus is back on the control: Escape there leaves the control, and the item stays open.
	await expect(control(page)).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(player(page).getByTestId('viewer')).toBeFocused();

	await expect(control(page)).toHaveAccessibleName('Labels, 1 shown');
	await expect(chips(page)).toHaveText(['line', 'ship', 'crew']);
	const [inside, past] = [await onPage(page, 50, 40), await onPage(page, 90, 40)];
	await expect.poll(() => fillOf(page)).toBeGreaterThan(4);

	await page.mouse.move(...inside);
	await expect(card(page)).toContainText('ship');
	await expect(card(page)).toContainText('flag red');
	// Its class stands under another, and has a colour of its own.
	await expect(card(page).getByTestId('label-path')).toHaveText('In vessel');
	await expect(card(page)).toContainText(/Accepted by Carol Lind, .*2026/);
	await expect(card(page).getByText('Carol Lind')).toHaveAttribute('title', 'dex~carol');
	await expect(card(page)).toContainText(/Harbour pages, published .*2026/);
	// It is still seen under the pointer, the card clear of it, in its class's colour, which the card shows too.
	const [left, top] = await onPage(page, 20, 20);
	const [right, bottom] = await onPage(page, 80, 60);
	await expect
		.poll(async () => {
			const at = (await card(page).boundingBox())!;
			return at.x >= right || at.x + at.width <= left || at.y >= bottom || at.y + at.height <= top;
		})
		.toBe(true);
	const swatch = await card(page)
		.locator('[data-slot="class-mark"]')
		.evaluate((el) => getComputedStyle(el).backgroundColor);
	const colour = swatch.match(/\d+/g)!.slice(0, 3).map(Number);
	expect(colour).toEqual([47, 111, 219]);
	await expect
		.poll(async () => {
			const drawn = await pixelAt(page, left, (top + bottom) / 2);
			return Math.max(...drawn.map((v, i) => Math.abs(v - colour[i]!)));
		})
		.toBeLessThanOrEqual(3);
	await page.mouse.move(...(await onPage(page, 125, 35)));
	await expect(card(page)).toContainText('crew');
	await page.mouse.move(...past);
	await expect(card(page)).toHaveCount(0);

	// The keyboard reads the same from the list at the foot, and turns nothing about the picture but what is lit.
	await expect(line(page)).toHaveText(/^\s*5 labels on this page\s*logbook$/);
	await expect(line(page).getByText('logbook')).toHaveAttribute('title', 'Set on the whole item');
	await line(page).focus();
	await page.keyboard.press('Enter');
	// Open, the list says the class of the whole page itself, so the line no longer does.
	await expect(foot(page).getByText('logbook')).toHaveCount(1);
	await expect(line(page)).toHaveText(/^\s*5 labels on this page\s*$/);
	const ship = foot(page).getByRole('button', { name: /^ship$/ });
	await ship.focus();
	await page.keyboard.press('Enter');
	await expect(ship).toHaveAttribute('aria-expanded', 'true');
	await expect(foot(page).getByTestId('label-facts')).toContainText(
		/flag red\s*Accepted by Carol Lind/,
	);
	// The words of the line, and the span marked in them.
	await foot(page).getByRole('button', { name: /^line/ }).click();
	await expect(foot(page).getByTestId('span-stretch')).toHaveText('ships');

	// Another page of the same letter has none, which is said.
	await player(page).getByRole('button', { name: 'Next page' }).click();
	await expect(foot(page)).toHaveText('No labels on this page');
	await expect(chips(page)).toHaveCount(0);

	await control(page).click();
	await pages.click();
	await expect(foot(page)).toHaveCount(0);
	await expect(page).not.toHaveURL(/labels=/);
});

test('two publishes at once are told apart by their line, and what is shown comes back from the address', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(letter(PAGES));
	await expect(chips(page)).toHaveText(['line', 'ship', 'crew']);

	await control(page).click();
	await list(page).getByRole('checkbox', { name: 'Second look' }).click();
	await expect(list(page).getByRole('checkbox', { name: 'Harbour calls' })).toBeDisabled();
	await expect(
		list(page).getByRole('checkbox', { name: 'Harbour calls' }),
	).toHaveAccessibleDescription(/Two can be shown at once: turn one off first$/);
	await page.keyboard.press('Escape');
	await expect(list(page)).toHaveCount(0);

	await expect(line(page)).toHaveText('Harbour pages 5 · Second look 1');
	// The second's box is (24, 26) to (84, 66), its line drawn and nothing in it: at (82, 64), past the first's box, the
	// page is as it is outside both.
	const [edge, own, bare] = await Promise.all([84, 82, 92].map((x) => onPage(page, x, 64)));
	await expect
		.poll(
			async () => (await pixelAt(page, ...edge!)).join() !== (await pixelAt(page, ...bare!)).join(),
		)
		.toBe(true);
	expect(await pixelAt(page, ...own!)).toEqual(await pixelAt(page, ...bare!));
	await page.mouse.move(...own!);
	await expect(card(page)).toContainText('Second look');

	// The address says which publish and not whose: whoever is sent the link may have no right to it.
	await expect(page).toHaveURL(new RegExp(`labels=${SECOND}`));
	expect(page.url()).not.toMatch(/second-look|annotations/);
	const colour = (): Promise<string> =>
		card(page)
			.locator('[data-slot="class-mark"]')
			.evaluate((el) => getComputedStyle(el).backgroundColor);
	const ship = await colour();
	// The same name in the other project is a class of its own, in that project's colour.
	expect(ship).not.toBe('rgb(47, 111, 219)');
	await expect(card(page).getByTestId('label-path')).toHaveCount(0);
	// Each class is in the colour it was, though the second's labels are the first to come this time.
	let answered = (): void => {};
	const second = new Promise<void>((done) => (answered = done));
	await page.route(/\/labels\/item\?/, async (route) => {
		const isSecond = route.request().url().includes('second-look');
		if (!isSecond) await second;
		await route.fulfill({ response: await route.fetch() });
		if (isSecond) answered();
	});
	await page.reload();
	await expect(control(page)).toHaveAccessibleName('Labels, 2 shown');
	await expect(line(page)).toHaveText('Harbour pages 5 · Second look 1');
	await expect(chips(page)).toHaveCount(3);
	const [x, y] = await onPage(page, 82, 64);
	await expect
		.poll(async () => {
			await page.mouse.move(x, y - 1);
			await page.mouse.move(x, y);
			return (await card(page).count()) > 0 ? colour() : null;
		})
		.toBe(ship);
});

test('labels published from a recording are on its time line, each opening at its moment', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await refusePlay(page);
	await asRecording(page, 'audio');
	await page.goto(letter(CALLS));

	const strip = player(page).getByTestId('time-strip');
	await expect(strip).toHaveAttribute('data-ready', 'true');
	await expect(strip.getByTestId('region-label')).toHaveText(['bell', 'voice']);
	// The bell is from 1 s to 2.5 s: its name begins where the strip's own axis has 1 s.
	// Both are read in one go: a moment after it is ready the strip's axis goes from 6 s to 30 s, and the name with it.
	await expect
		.poll(() =>
			strip.evaluate((el: HTMLElement) => {
				const name = el.querySelector<HTMLElement>('[data-testid="region-label"]')!;
				const { from, pixelSeconds } = el.dataset;
				return Math.abs(
					Number(from) + Number.parseFloat(name.style.left) * Number(pixelSeconds) - 1,
				);
			}),
		)
		.toBeLessThan(0.05);

	await entered(page);
	const bell = (await strip.getByTestId('region-label').first().boundingBox())!;
	await page.mouse.move(bell.x + bell.width / 2, bell.y + bell.height / 2);
	await expect(card(page)).toContainText(/bell\s*0:01\.0–0:02\.5/);

	await expect(line(page)).toHaveText('2 labels on this recording');
	await line(page).click();
	await foot(page)
		.getByRole('button', { name: /^voice/ })
		.click();
	await expect
		.poll(() =>
			player(page)
				.locator('audio')
				.evaluate((el: HTMLMediaElement) => el.currentTime),
		)
		.toBe(3.5);

	// Of a picture's labels a recording shows what the whole item is, and has nowhere to draw the rest.
	await control(page).click();
	await list(page).getByRole('checkbox', { name: 'Harbour pages' }).click();
	await expect(line(page)).toHaveText('Harbour calls 2 · Harbour pages 1');
});

test('labels published from a film are on its frames, a track between its keyframes too', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await refusePlay(page);
	await asRecording(page, 'video');
	await serveFilm(page, 6);
	await page.goto(letter(FILMS));

	const video = player(page).locator('video');
	const ship = chips(page).filter({ hasText: 'ship' });
	const flag = chips(page).filter({ hasText: 'flag' });
	const seek = (seconds: number): Promise<void> =>
		video.evaluate((el: HTMLVideoElement, to) => {
			el.currentTime = to;
		}, seconds);
	const left = async (): Promise<number> => (await ship.boundingBox())?.x ?? Number.NaN;
	/** Where the ship's name stands `seconds` in, from the picture's left and in the picture's own pixels, of which the
	 *  film is 320 wide: once the frame there is drawn, and the stage has the size it keeps. */
	const standsAt = async (seconds: number, x: number): Promise<void> => {
		await seek(seconds);
		await expect
			.poll(async () => {
				const stage = (await player(page).getByTestId('viewer-media').boundingBox())!;
				const scale = Math.min(stage.width / 320, stage.height / 240);
				return Math.abs((await left()) - stage.x - (stage.width - 320 * scale) / 2 - x * scale);
			})
			.toBeLessThan(5);
	};
	await expect(player(page).getByTestId('time-strip')).toHaveAttribute('data-ready', 'true');
	await expect(ship).toHaveText('ship');
	// The flag is an outline on frame 0 alone: gone with its card on any other, and there again on the way back.
	await expect(flag).toHaveCount(1);
	await entered(page);
	const picture = (await player(page).getByTestId('viewer-media').boundingBox())!;
	const size = Math.min(picture.width / 320, picture.height / 240);
	await page.mouse.move(
		picture.x + picture.width / 2 + (50 - 160) * size,
		picture.y + picture.height / 2 + (28 - 120) * size,
	);
	await expect(card(page)).toContainText('flag');
	await seek(2.02);
	await expect(flag).toHaveCount(0);
	await expect(card(page)).toHaveCount(0);
	await seek(0.02);
	await expect(flag).toHaveCount(1);
	// From x = 20 on frame 0 to x = 220 on frame 100, at 25 frames a second: half way there on frame 50.
	await standsAt(0.02, 20);
	await standsAt(4.02, 220);
	await standsAt(2.02, 120);

	// Past the frame it left the picture at, it is in no frame, and still on the list.
	await seek(5.5);
	await expect(chips(page)).toHaveCount(0);
	await expect(line(page)).toHaveText('2 labels on this video');
	await line(page).click();
	await foot(page).getByRole('button', { name: /^ship/ }).click();
	await expect(ship).toBeVisible();
	await expect
		.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
		.toBeLessThan(0.1);
});

test('labels published from texts are marked in the words the Player shows, the second of two dashed', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	// The link names no panel: an item that is only a text opens on its Row, but where labels are shown on it.
	await page.goto(
		at('lake~acme$memos', ['memo0', '1'], [WORDS, OTHER]).replace('&panel=player', ''),
	);

	const text = player(page).getByRole('region', { name: 'Text of Memo 1' });
	await expect(text.getByTestId('item-text')).toHaveCount(1);
	await expect(text.getByTestId('span-tag')).toHaveText(['person', 'cargo']);
	await expect(text.getByTestId('ghost-tag')).toHaveText(['person']);
	// "the harbour master" is cut at both publishes' edges: "the " the second's alone, the rest of both.
	await expect(text.getByTestId('span-stretch')).toHaveText(['harbour master', 'salt']);
	const second = text.locator('[data-offset="8"]');
	await expect(second).toHaveText('the ');
	await expect(second).toHaveCSS('background-image', /repeating-linear-gradient/);

	await text.getByText('salt', { exact: true }).hover();
	await expect(card(page)).toContainText('cargo');
	await expect(card(page)).toContainText('Harbour words');
	await second.hover();
	await expect(card(page)).toContainText('Other words');
	await expect(foot(page)).toContainText('Harbour words 2 · Other words 1');
});

test('labels of a text that has changed since are marked in the words it had, under its own', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.route(/\/api\/doc-chunks\/[0-9a-f]{32}\?/, async (route) => {
		const answer = await route.fetch();
		const [lines] = tablesOf(new Uint8Array(await answer.body()));
		const corrected = rowsOf(lines!).map((row) => ({
			...row,
			text: String(row.text).replace('writes', 'wrote'),
		}));
		await route.fulfill({
			response: answer,
			body: Buffer.from(answerBytes(likeTable(lines!, corrected))),
		});
	});
	await page.goto(at('lake~acme$memos', ['memo0', '1'], [WORDS]));

	const text = player(page).getByRole('region', { name: 'Text of Memo 1' });
	await expect(text).toContainText(
		'The text has changed since Harbour words labelled it. It was then:',
	);
	const [now, then] = [text.getByTestId('item-text').first(), text.getByTestId('item-text').last()];
	await expect(now).toHaveText('Line 2: the harbour master wrote of salt and grain.');
	await expect(now.getByTestId('span-tag')).toHaveCount(0);
	await expect(then.getByTestId('span-tag')).toHaveText(['person', 'cargo']);
});

test('a publish an address names that the reader may not read, or of a later format, is said by name beside what is shown', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(letter(publish(9), FUTURE));
	await expect(foot(page).getByTestId('labels-not-shown')).toHaveText([
		'The labels of publish 000000000009 are not shown: it is gone, or you may not read it.',
		'The labels of From the future are not shown: its labels are of format 99, which this version of the workbench cannot draw.',
	]);
	await page.goto(letter(publish(9), PAGES));
	await expect(chips(page)).toHaveText(['line', 'ship', 'crew']);
	await expect(foot(page).getByTestId('labels-not-shown')).toHaveCount(1);
	await expect(control(page)).toHaveAccessibleName('Labels, 2 shown');

	// A dataset whose labels the reader has no right to is as one never published from.
	await page.goto('/datasets/lake~acme%24maps?q=harbour');
	await page
		.getByRole('list', { name: 'Search results' })
		.getByRole('button', { name: /Soundings/ })
		.click();
	await control(page).click();
	await expect(list(page)).toHaveText('No published labels of this dataset that you can see.');
});

test('labels no lineage tells of are shown where the annotator names their table, and a dataset with no lakehouse says why it has none', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	const asked: string[] = [];
	await page.route('**/api/annotator/published?*', (route) => {
		asked.push(new URL(route.request().url()).searchParams.get('dataset') ?? '');
		return route.fulfill({
			json: { tables: ['lake~annotations$acme$harbour-pages'], more: false },
		});
	});
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/labels(\?|$)/, (route) =>
		new URL(route.request().url()).searchParams.has('table')
			? route.fallback()
			: route.fulfill({ json: { publishes: [], said: [] } }),
	);
	await page.goto(letter());
	await control(page).click();
	await list(page).getByRole('checkbox', { name: 'Harbour pages' }).click();
	await expect(chips(page)).toHaveText(['line', 'ship', 'crew']);
	expect(asked).toEqual(['lake~acme$letters']);

	const off = 'Labels are published to a lakehouse, and this deployment names none';
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+(\?|$)/, async (route) => {
		const answer = await route.fetch();
		await route.fulfill({
			response: answer,
			json: { ...((await answer.json()) as object), labels_off: off },
		});
	});
	await page.goto(letter());
	await expect(control(page)).toHaveAttribute('aria-disabled', 'true');
	await expect(control(page)).toHaveAccessibleDescription(off);
});

test('labels left out by a bound or made on another version are said, and those of missing items counted when asked', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.route(/\/labels\/item\?/, async (route) => {
		const answer = await route.fetch();
		const [labels] = tablesOf(new Uint8Array(await answer.body()));
		const facts = JSON.parse(labels!.schema.metadata.get('labels') ?? '{}') as object;
		labels!.schema.metadata.set(
			'labels',
			JSON.stringify({ ...facts, cut: 'the first 10,000', shortened: 2, other_versions: [1] }),
		);
		await route.fulfill({
			response: answer,
			body: Buffer.from(answerBytes(likeTable(labels!, rowsOf(labels!)))),
		});
	});
	await page.goto(letter(PAGES));
	await expect(foot(page).getByTestId('labels-note')).toHaveText([
		'Not every label is shown: the first 10,000.',
		'2 labels held a text, a shape or fields too long to show whole.',
	]);
	const folded = foot(page).getByRole('button', { name: /from another version of the data/ });
	await expect(folded).toBeVisible();
	await expect(foot(page).getByTestId('labels-made-on')).toBeHidden();
	await folded.click();
	await expect(foot(page).getByTestId('labels-made-on')).toHaveText(
		'Made on version 1 of the data; the page shows another.',
	);

	let counting = 0;
	let answered = (): void => {};
	const held = new Promise<void>((done) => (answered = done));
	await page.route(/\/labels\/gone\?/, async (route) => {
		counting += 1;
		if (counting === 1) return held.then(() => route.abort()).catch(() => {});
		const answer = await route.fetch();
		const counted = { items: 3, gone: 2, labels: 7, examples: [['letter-009', '0']] };
		await route.fulfill({
			response: answer,
			json: { ...((await answer.json()) as object), ...counted },
		});
	});
	await control(page).click();
	const count = list(page).getByRole('button', { name: 'Count labels of missing items' });
	expect(counting).toBe(0);
	const given = page.waitForEvent('requestfailed', (request) =>
		request.url().includes('/labels/gone'),
	);
	// The button counts and keeps the focus: the key pressed next is its own, not the checkbox's above it.
	await count.focus();
	await page.keyboard.press('Space');
	const busy = list(page).getByRole('button', { name: 'Counting…' });
	await expect(busy).toHaveAttribute('aria-busy', 'true');
	await expect(busy).toBeFocused();
	await page.keyboard.press('Space');
	expect(counting).toBe(1);
	await list(page).getByRole('button', { name: 'Stop' }).click();
	await given;
	answered();
	await count.click();
	await expect(list(page).getByRole('status')).toHaveText(
		'2 of 3 items are missing, with 7 labels: letter-009 / 0 and others.',
	);
});

test('labels are drawn on the picture the reader stopped at, also where others were turned past before the first had come', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	let arrive = (): void => {};
	const held = new Promise<void>((done) => (arrive = done));
	const asked: string[] = [];
	// A page's picture is fetched; a thumbnail is an element's.
	await page.route(/\/signed-media\/[\w-]+$/, async (route) => {
		if (route.request().resourceType() === 'fetch' && route.request().method() === 'GET') {
			asked.push(route.request().url());
			await held;
		}
		await route.fallback();
	});
	await page.goto(letter(PAGES));
	await expect.poll(() => asked.length).toBe(1);
	await player(page).getByRole('button', { name: 'Next page' }).click();
	await expect.poll(() => asked.length).toBe(2);
	await player(page).getByRole('button', { name: 'Previous page' }).click();
	await expect.poll(() => asked.length).toBe(3);
	arrive();
	await expect(chips(page)).toHaveText(['line', 'ship', 'crew']);
	await expect.poll(() => fillOf(page)).toBeGreaterThan(4);
});

test('a narrow Player keeps every button of its header in it, and the whole screen keeps the labels’ line, folded', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto(letter(PAGES));
	await expect(chips(page)).toHaveCount(3);
	for (const width of [250, 200]) {
		await narrow(page, 'Player', 2, 'ArrowRight', width);
		await expect
			.poll(async () => {
				const panel = (await player(page).boundingBox())!;
				const out: string[] = [];
				for (const name of ['Previous page', 'Next page', 'Labels, 1 shown', 'Fullscreen']) {
					const button = (await player(page).getByRole('button', { name }).boundingBox())!;
					if (button.x < panel.x || button.x + button.width > panel.x + panel.width) out.push(name);
				}
				return out;
			}, `the buttons outside a Player ${width} px wide`)
			.toEqual([]);
		await expect(player(page).getByTestId('viewer-title')).toBeVisible();
	}

	await line(page).click();
	await expect(line(page)).toHaveAttribute('aria-expanded', 'true');
	await player(page).getByRole('button', { name: 'Fullscreen' }).click();
	await expect(player(page).getByRole('button', { name: 'Exit fullscreen' })).toBeVisible();
	await expect(line(page)).toHaveText(/5 labels on this page/);
	await expect(line(page)).toHaveAttribute('aria-expanded', 'false');

	// The whole screen holds what its controls open: the keys pressed there turn no page behind it.
	await control(page).click();
	await list(page).getByRole('checkbox').first().focus();
	await page.keyboard.press('PageDown');
	await page.keyboard.press('Escape');
	await expect(list(page)).toHaveCount(0);
	await expect(player(page).getByTestId('viewer-position')).toHaveText('Page 1 of 2');
	await page.keyboard.press('PageDown');
	await expect(player(page).getByTestId('viewer-position')).toHaveText('Page 2 of 2');
});

test('labels whose table was made again since are read from the one that is there now', async ({
	page,
	context,
	consoleGuard,
}) => {
	consoleGuard.allowRefusal(410, /\/labels\/item\?/, 'the version the list names is gone');
	await signIn(context, person('Ada'));
	// The list names a version the table no longer has, until it is asked again.
	let asked = 0;
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/labels(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const listing = (await answer.json()) as { publishes: { at: string }[] };
		asked += 1;
		if (asked === 1) for (const each of listing.publishes) each.at = '1@2020-01-01T00:00:00Z';
		await route.fulfill({ response: answer, json: listing });
	});
	await page.route(/\/labels\/item\?.*version=1(@|%40)2020/, (route) =>
		route.fulfill({
			status: 410,
			contentType: 'application/problem+json',
			json: { title: 'Gone', status: 410, detail: 'the labels table was made again since' },
		}),
	);
	await page.goto(letter(PAGES));
	const refused = foot(page).getByTestId('labels-not-shown');
	await expect(refused).toContainText('the labels table was made again since');

	await refused.getByRole('button', { name: 'Try again' }).click();

	await expect(chips(page)).toHaveText(['line', 'ship', 'crew']);
	await expect(refused).toHaveCount(0);
});
