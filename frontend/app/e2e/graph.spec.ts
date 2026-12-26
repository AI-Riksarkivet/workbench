import type { Locator, Page } from '@playwright/test';
import { graphDrawn } from './graph-drawn';
import { footer, shown, toolbar } from './panel';
import { EDGE } from './ports';
import { animationFrames, entered, expect, person, signIn, test } from './session';
import type { MockIdentity } from './mock-oidc';

// The steps a reader takes on a graph drawn, on Chromium's software adapter: a node expanded in place, the graph narrowed
// to one, the paths between two, back; by the pointer and by the keyboard, whose nodes are the options of a listbox.

const nodes = (page: Page) => page.getByRole('listbox', { name: 'Nodes of the graph' });
const active = (page: Page) => nodes(page).getByRole('option');

/** Open the letters' graph, or another its door answers, and wait until it takes the pointer. */
async function open(page: Page, query: string, nodes = 6): Promise<void> {
	await page.goto(`/datasets/lake~acme%24letters?${query}`);
	await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-ready', 'true');
	await entered(page);
	await rests(page, nodes);
}

/** Where the `i`th node is drawn, in the page. */
async function placeOf(page: Page, i: number): Promise<[number, number]> {
	const box = (await page.getByTestId('graph-canvas').boundingBox())!;
	const [x, y] = (await graphDrawn(page))!.places[i]!;
	return [box.x + x, box.y + y];
}

/** Sooner than the app itself gives a read up (8 s), so that what is seen is the reader's doing. */
const BEFORE_TIMEOUT = { timeout: 5_000 };

type At = readonly [x: number, y: number];
/** Press at one place of the page, and let go at another; settled once what the drop left is drawn, so a check of the
 *  frame drawn last is not of one drawn while the button was down. */
async function drag(page: Page, from: At, to: At): Promise<void> {
	await page.mouse.move(...from);
	await page.mouse.down();
	await page.mouse.move(...to, { steps: 4 });
	await page.mouse.up();
	await animationFrames(page, 2);
}

/** Wait until the graph stands still with this many entities. */
const rests = (page: Page, nodes: number): Promise<void> =>
	expect
		.poll(async () => {
			const drawn = await graphDrawn(page);
			return drawn?.still ? drawn.nodes : null;
		})
		.toBe(nodes);

/** Wait until the graph stands still with this many entities, fitted to the canvas as large as it is now: every one is
 *  within it. */
const fits = (page: Page, nodes: number): Promise<void> =>
	expect
		.poll(async () => {
			const [drawn, on] = [
				await graphDrawn(page),
				await page.getByTestId('graph-canvas').boundingBox(),
			];
			if (!drawn?.still || drawn.nodes !== nodes || on === null) return null;
			const outside = drawn.places.filter(
				([x, y]) => x < 0 || y < 0 || x > on.width || y > on.height,
			);
			return { zoom: drawn.zoom, outside };
		})
		.toEqual({ zoom: 1, outside: [] });

/** Do one act of the `i`th node's menu, opened with the mouse, which selects nothing: no detail takes room from the
 *  graph. */
async function act(page: Page, i: number, name: string): Promise<void> {
	await page.mouse.click(...(await placeOf(page, i)), { button: 'right' });
	await page.getByRole('menuitem', { name }).click();
	await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none');
}

/** What lies over the graph's canvas (its legend, the zoom controls, a note): left, top, width and height from the
 *  canvas's top left. */
async function overCanvas(page: Page): Promise<[number, number, number, number][]> {
	const on = (await page.getByTestId('graph-canvas').boundingBox())!;
	const over = await Promise.all(
		(await page.locator('[data-over-canvas]').all()).map((o) => o.boundingBox()),
	);
	return over.flatMap((o) => (o === null ? [] : [[o.x - on.x, o.y - on.y, o.width, o.height]]));
}
const meet = (a: readonly number[], b: readonly number[]): boolean =>
	a[0]! < b[0]! + b[2]! && b[0]! < a[0]! + a[2]! && a[1]! < b[1]! + b[3]! && b[1]! < a[1]! + a[3]!;

/** The counts of the buttons of a legend, summed. */
const summed = async (legend: Locator): Promise<number> =>
	(await legend.getByRole('button', { name: /\d$|points?$/ }).allTextContents()).reduce(
		(n, text) => n + Number(/([\d,]+)\s*$/.exec(text)?.[1]?.replace(',', '') ?? 0),
		0,
	);

/** Have one door of the viewer answer `who` another way. */
async function fault(page: Page, who: MockIdentity, path: string, kind: string): Promise<void> {
	const params = new URLSearchParams({ sub: who.sub, path, kind });
	await page.request.post(`${EDGE}/api/viewer/__fault?${params}`);
}

/** Ask for the paths from one entity to another, both found by the search. */
async function findPaths(page: Page, from: string, to: string): Promise<void> {
	const search = page.getByRole('combobox', { name: 'Search entities' });
	await search.fill(from);
	await page.getByRole('option', { name: new RegExp(`^${from}\\b`) }).click();
	await page.getByRole('button', { name: 'Paths from here…' }).click();
	await search.fill(to);
	await page.getByRole('option', { name: new RegExp(`^${to}\\b`) }).click();
}

test('a double click adds an entity’s neighbours in place, which the legend counts, the footer saying how many more it has, another takes them away, and each step can be gone back from and forward to again', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	// Nowhere to go back to, and nothing said of it.
	const steps = page.getByRole('group', { name: 'Steps on the graph' });
	await expect(steps).toHaveCount(0);
	// The fleet, the fourth entity: three neighbours of its are not drawn, and an expansion here adds two at most.
	const [x, y] = await placeOf(page, 3);
	await page.mouse.dblclick(x, y);
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 11 relationships');
	const unshown = footer(page, 'Graph').getByRole('button', { name: '1 neighbour not shown' });
	await expect(unshown).toBeVisible();
	await expect.poll(async () => (await graphDrawn(page))?.nodes).toBe(8);
	// The legend's counts are the footer's entities.
	const legend = page.getByRole('group', { name: 'Types shown' });
	await expect.poll(() => summed(legend)).toBe(8);

	// On the graph itself, clear of its legend, each arrow says what it does.
	const did = 'the neighbours of The fleet were added';
	const back = steps.getByRole('button', { name: `Back: before ${did}`, exact: true });
	await expect(back).toBeVisible();
	const over = await overCanvas(page);
	expect(over.flatMap((a, i) => over.slice(i + 1).filter((b) => meet(a, b)))).toEqual([]);
	await back.press('Enter');
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 6 relationships');
	await expect(unshown).toHaveCount(0);
	// The first press of the double click was a step too: it selected the fleet.
	const selected = 'The fleet was selected';
	await steps.getByRole('button', { name: `Back: before ${selected}`, exact: true }).press('Enter');
	await expect(steps.getByRole('button', { name: 'Back', exact: true })).toBeDisabled();
	// The arrow pressed turned itself off: the graph has the focus, and its keys.
	await expect(nodes(page)).toBeFocused();
	await steps.getByRole('button', { name: `Forward: after ${selected}`, exact: true }).click();
	await steps.getByRole('button', { name: `Forward: after ${did}`, exact: true }).click();
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 11 relationships');

	// The camera may ease to hold the new ones.
	await rests(page, 8);
	const [again, down] = await placeOf(page, 3);
	await page.mouse.dblclick(again, down);
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 6 relationships');
	await expect(unshown).toHaveCount(0);
});

test('back gives back the entity selected before, with its detail, its rows and its place in the address, and forward the later one', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	const detail = (name: string): Locator => page.getByRole('complementary', { name, exact: true });
	/** What stands beside the graph, what the results list, and what the address names. */
	const stands = async (name: string, id: RegExp): Promise<void> => {
		await expect(detail(name)).toBeVisible();
		await expect(page.getByRole('complementary')).toHaveCount(1);
		await expect(toolbar(page, 'Results')).toContainText(`Graph: ${name}`);
		await expect(shown(page, 'Results')).toHaveText('1 row of the graph selection');
		await expect(page).toHaveURL(id);
	};
	await page.mouse.click(...(await placeOf(page, 3)));
	await stands('The fleet', /entity=Entity%3Aa000000000000004/);
	await detail('The fleet').getByRole('button', { name: 'to The harbour', exact: true }).click();
	await stands('The harbour', /entity=Entity%3Aa000000000000002/);

	const steps = page.getByRole('group', { name: 'Steps on the graph' });
	await steps.getByRole('button', { name: 'Back: before The harbour was selected' }).click();
	await stands('The fleet', /entity=Entity%3Aa000000000000004/);
	await steps.getByRole('button', { name: 'Back: before The fleet was selected' }).click();
	await expect(page.getByRole('complementary')).toHaveCount(0);
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await expect(page).not.toHaveURL(/entity=/);
	await steps.getByRole('button', { name: 'Forward: after The fleet was selected' }).click();
	await stands('The fleet', /entity=Entity%3Aa000000000000004/);
});

test('an item open in the Player stays open while entities are selected in the graph and their rows listed', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A map of the harbour/ })
		.click();
	const player = page.getByRole('region', { name: 'Player' });
	const map = player.getByRole('heading', { name: 'A map of the harbour' });
	await expect(map).toBeVisible();
	await rests(page, 6);

	await page.mouse.click(...(await placeOf(page, 3)));
	await expect(shown(page, 'Results')).toHaveText('1 row of the graph selection');
	await expect(map).toBeVisible();
	await expect(player.getByText('Nothing selected')).toHaveCount(0);
});

test('the keyboard walks the graph node by node, expands one, shows its neighbours alone and the whole again, and goes back', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	await nodes(page).focus();
	// It starts on the best connected, and an arrow goes to the nearest node that way.
	await expect(active(page)).toHaveText('The harbour, Place, joined to 3 nodes here');
	/** The arrow that leads from one entity to another. */
	const way = async (from: number, to: number): Promise<string> => {
		const { places } = (await graphDrawn(page))!;
		const [dx, dy] = [places[to]![0] - places[from]![0], places[to]![1] - places[from]![1]];
		if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? 'ArrowRight' : 'ArrowLeft';
		return dy > 0 ? 'ArrowDown' : 'ArrowUp';
	};
	await page.keyboard.press(await way(1, 3));
	await expect(active(page)).toHaveText('The fleet, Organisation, joined to 1 node here');

	await page.keyboard.press('e');
	await expect(active(page)).toHaveText(
		'The fleet, Organisation, joined to 3 nodes here, expanded, 1 more not shown',
	);
	await page.keyboard.press('n');
	await expect(page.getByText('Only The fleet and its 3 neighbours')).toBeVisible();
	await expect(shown(page, 'Graph')).toHaveText('4 entities and 6 relationships');
	await page.getByRole('button', { name: 'Show all' }).click();
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 11 relationships');

	await nodes(page).focus();
	await page.keyboard.press('m');
	const menu = page.getByRole('menu', { name: 'Acts on The fleet' });
	await menu.getByRole('menuitem', { name: 'Collapse' }).click();
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 6 relationships');
	await expect(nodes(page)).toBeFocused();
	await page.keyboard.press('Control+z');
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 11 relationships');
	await page.keyboard.press('Control+Shift+z');
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 6 relationships');

	// On an entity it had added when that is gone back from, the keys go on from the best connected, and Alt+← is still the
	// graph's, never the browser's way back.
	await rests(page, 6);
	await page.keyboard.press('e');
	await rests(page, 8);
	await page.keyboard.press(await way(3, 6));
	await expect(active(page)).toHaveText(/^The (pilot|customs house), /);
	await page.keyboard.press('Control+z');
	await expect(active(page)).toHaveText('The harbour, Place, joined to 3 nodes here');
	const left = await nodes(page).evaluate((list) =>
		list.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'ArrowLeft',
				altKey: true,
				bubbles: true,
				cancelable: true,
			}),
		),
	);
	expect(left).toBe(false);
});

test('a double click opens an entity where its detail comes to lie under the pointer, and presses and selects nothing of the detail', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	const { x, y, width, height } = (await page.getByTestId('graph-canvas').boundingBox())!;
	const at: At = [x + width - 100, y + height / 2];
	const detail = page.getByRole('complementary', { name: 'The fleet' });
	// The second press counts within a moment of the first, which a busy machine may let pass.
	await expect(async () => {
		if (await detail.isVisible())
			await detail.getByRole('button', { name: 'Close The fleet' }).click();
		await expect.poll(async () => (await graphDrawn(page))?.still).toBe(true);
		const [left, top] = await placeOf(page, 3);
		const empty: At = [x + 30, y + 130];
		await drag(page, empty, [empty[0] + at[0] - left, empty[1] + at[1] - top]);
		await page.mouse.click(...at);
		await expect(detail).toBeVisible();
		await page.mouse.down({ clickCount: 2 });
		await page.mouse.up({ clickCount: 2 });
		await expect(shown(page, 'Graph')).toHaveText('8 entities and 11 relationships', {
			timeout: 1000,
		});
	}).toPass();
	await expect(detail).toBeVisible();
	expect(await page.evaluate(() => getSelection()?.toString())).toBe('');
});

test('an entity is moved by dragging it, by its keys and from its menu, those that relate to it alone along with it, and each move is gone back from', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	const before = (await graphDrawn(page))!.places;
	/** How far each entity stands from where the graph was opened with it. */
	const gone = async () =>
		(await graphDrawn(page))!.places.map(([x, y], i) => [
			Math.round(x - before[i]![0]),
			Math.round(y - before[i]![1]),
		]);
	/** The harbour gone this far, and the fleet and the soundings, which relate to nothing else. */
	const along = (x: number, y: number) =>
		before.map((_, i) => ([1, 3, 4].includes(i) ? [x, y] : [0, 0]));
	const [x, y] = await placeOf(page, 1);

	await drag(page, [x, y], [x + 60, y - 30]);
	await expect.poll(gone).toEqual(along(60, -30));
	// The graph's keys act from where the pointer was.
	await page.keyboard.press('Control+z');
	await expect.poll(gone).toEqual(along(0, 0));

	// No further than the canvas's edge, where it can still be taken hold of.
	await drag(page, [x, y], [x - 5000, y]);
	await expect.poll(async () => (await graphDrawn(page))?.places[1]?.[0]).toBeCloseTo(24, 0);
	await page.keyboard.press('Control+z');
	await expect.poll(gone).toEqual(along(0, 0));

	await page.keyboard.press('Alt+ArrowRight');
	await expect.poll(gone).toEqual(along(24, 0));
	await page.keyboard.press('Control+z');
	await expect.poll(gone).toEqual(along(0, 0));

	await page.keyboard.press('m');
	await page.getByRole('menuitem', { name: 'Move…' }).click();
	const asked = page.getByText('Moving The harbour: click where it should stand');
	await expect(asked).toBeVisible();
	const [left, top] = before[1]!;
	await page.getByTestId('graph-canvas').click({ position: { x: left - 50, y: top + 40 } });
	await expect.poll(gone).toEqual(along(-50, 40));
	await expect(asked).toBeHidden();
});

test('a line the pointer rests on is read whole, both ways, in a card that goes along it beside the line and leaves when the pointer does', async ({
	page,
	context,
}) => {
	const barbara = person('Barbara');
	await signIn(context, barbara);
	await fault(page, barbara, '/api/graph/subgraph', 'both-ways');
	await open(page, 'max=graph');
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 10 relationships');
	const card = page.getByTestId('graph-card');
	const [a, b] = [await placeOf(page, 0), await placeOf(page, 1)];
	/** This far along the line from the harbour master to the harbour, 0 to 1. */
	const along = (t: number): [number, number] => [
		a[0] + (b[0] - a[0]) * t,
		a[1] + (b[1] - a[1]) * t,
	];
	/** What of the line the card lies over, its two ends included. */
	const covered = async (): Promise<number[]> => {
		const box = (await card.boundingBox())!;
		return Array.from({ length: 21 }, (_, i) => i / 20).filter((t) =>
			meet([...along(t), 0, 0], [box.x, box.y, box.width, box.height]),
		);
	};

	await page.mouse.move(...along(0.4));
	await expect(card).toHaveText(
		/^\s*The harbour master\s*The harbour\s*works at\s*The harbour\s*The harbour master\s*pays, houses\s*since 1899\s*in kind\s*late\s*and more\s*7 relationships between them\s*$/,
	);
	await expect
		.poll(async () => {
			const drawn = await graphDrawn(page);
			return drawn && { lit: drawn.lit, dimmed: drawn.dimmed };
		})
		.toEqual({ lit: 2, dimmed: 0 });
	expect(await covered()).toEqual([]);
	const at = (await card.boundingBox())!;
	await page.mouse.move(...along(0.6));
	const [dx, dy] = [(b[0] - a[0]) * 0.2, (b[1] - a[1]) * 0.2];
	await expect
		.poll(async () => {
			const now = (await card.boundingBox())!;
			return Math.hypot(now.x - at.x - dx, now.y - at.y - dy);
		})
		.toBeLessThan(2);
	expect(await covered()).toEqual([]);

	await page.mouse.move(a[0], a[1] - 150);
	await expect(card).toHaveCount(0);
	await expect.poll(async () => (await graphDrawn(page))?.lit).toBe(0);
});

test('what the graph lights is what lies under the pointer, though a press opened the trail over it, a wheel spread it or a step back was taken under it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	const lit = async () => {
		const { lit: edges, dimmed } = (await graphDrawn(page))!;
		return { edges, dimmed };
	};
	/** What is lit under the pointer that rests at a place, and once it came there again. */
	const under = async ([x, y]: At) => {
		await animationFrames(page, 2);
		const resting = await lit();
		await page.mouse.move(x + 1, y);
		await page.mouse.move(x, y);
		await animationFrames(page, 2);
		return [resting, await lit()];
	};

	await open(page, 'panel=results&panel=graph');
	const pressed = await placeOf(page, 1);
	await page.mouse.click(...pressed);
	await expect(page.getByRole('complementary', { name: 'The harbour' })).toBeVisible();
	await fits(page, 6);
	let [resting, came] = await under(pressed);
	expect(resting).toEqual(came);

	await open(page, 'max=graph');
	const [x, y] = await placeOf(page, 1);
	const beside: At = [x + 15, y + 8];
	await page.mouse.move(...beside);
	await expect.poll(lit).toEqual({ edges: 3, dimmed: 2 });
	await page.mouse.wheel(0, -1200);
	await expect.poll(async () => (await graphDrawn(page))?.zoom).toBeGreaterThan(3);
	[resting, came] = await under(beside);
	expect(resting).toEqual(came);
	expect(came).toEqual({ edges: 0, dimmed: 0 });

	// The fleet goes back from under the pointer, and the keys then light the harbour.
	await open(page, 'max=graph');
	const from = await placeOf(page, 3);
	await drag(page, from, [from[0] + 60, from[1] + 50]);
	await expect.poll(lit).toEqual({ edges: 1, dimmed: 4 });
	await page.keyboard.press('Control+z');
	const away = async () => {
		const [left, top] = await placeOf(page, 3);
		return Math.hypot(left - from[0], top - from[1]);
	};
	await expect.poll(away).toBeLessThan(1);
	await page.keyboard.press('Home');
	await expect.poll(lit).toEqual({ edges: 3, dimmed: 2 });
});

test('a press that shakes by two pixels moves nothing and is a press, and the graph goes on fitting itself', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	const { places } = (await graphDrawn(page))!;
	const shaken = async ([x, y]: At): Promise<void> => {
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + 1, y + 1);
		await page.mouse.move(x + 2, y + 1);
		await page.mouse.up();
		await animationFrames(page, 2);
	};
	const { x, y } = (await page.getByTestId('graph-canvas').boundingBox())!;
	await shaken([x + 20, y + 120]);
	expect((await graphDrawn(page))!.places).toEqual(places);

	await shaken(await placeOf(page, 3));
	await expect(page.getByRole('complementary', { name: 'The fleet' })).toBeVisible();
	await fits(page, 6);
});

test('an expansion leaves the reader’s view as it is where that shows the entity and what was added, and else moves it until it does', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	// The graph stands taller than it is wide: what an expansion adds lies wider apart than the canvas holds.
	await page.setViewportSize({ width: 1200, height: 1000 });
	await open(page, 'panel=results&panel=graph');
	const { x, y, width, height } = (await page.getByTestId('graph-canvas').boundingBox())!;
	const seen = async () =>
		(await graphDrawn(page))!.places.slice(0, 6).map((at) => at.map(Math.round));
	/** The fleet and what expanding it added that lie outside the canvas. */
	const missed = async () => {
		const { places } = (await graphDrawn(page))!;
		return [3, 6, 7].filter((i) => {
			const [left, top] = places[i] ?? [-1, -1];
			return left < 0 || top < 0 || left > width || top > height;
		});
	};

	const opened = await seen();
	await drag(page, [x + width - 20, y + 60], [x + width - 220, y + 20]);
	const panned = opened.map(([left, top]) => [left! - 200, top! - 40]);
	await expect.poll(seen).toEqual(panned);
	await act(page, 3, 'Expand');
	await rests(page, 8);
	expect(await missed()).toEqual([]);
	expect(await seen()).toEqual(panned);
	await act(page, 3, 'Collapse');
	await rests(page, 6);

	await page.mouse.move(...(await placeOf(page, 3)));
	await page.mouse.wheel(0, -1800);
	await expect.poll(async () => (await graphDrawn(page))?.zoom).toBeGreaterThan(5);
	await act(page, 3, 'Expand');
	await rests(page, 8);
	expect(await missed()).toEqual([]);
});

test('the detail of an entity of many neighbours, and a list of many paths, scroll within the panel and leave the graph in it', async ({
	page,
	context,
}) => {
	const barbara = person('Barbara');
	await signIn(context, barbara);
	for (const door of ['subgraph', 'search', 'entity', 'paths'])
		await fault(page, barbara, `/api/graph/${door}`, 'crowded');
	await open(page, 'panel=results&panel=graph', 80);
	/** How far what holds the graph can be scrolled, CSS px: not at all once the canvas has the size left to it, since the
	 *  graph and what is listed beside it fit the panel, where a long list scrolls in a place of its own. */
	const scrolls = (): Promise<number> =>
		page.getByTestId('graph-canvas').evaluate((canvas) => {
			let most = 0;
			for (let box = canvas.parentElement; box !== null; box = box.parentElement)
				most = Math.max(most, box.scrollHeight - box.clientHeight);
			return most;
		});

	await page.mouse.click(...(await placeOf(page, 0)));
	const detail = page.getByRole('complementary', { name: 'Harbour 0' });
	await expect(detail.getByRole('list', { name: 'Related' })).toContainText('Holding 0.9');
	await expect(detail).toContainText('and 7 more');
	await expect(detail).toContainText('Passages (40)');
	await expect.poll(scrolls).toBe(0);

	await findPaths(page, 'Harbour 0', 'Harbour 4');
	const paths = page.getByRole('complementary', { name: 'Harbour 0 to Harbour 4' });
	await expect(paths.getByRole('status')).toHaveText('6 shortest paths, 4 steps each.');
	await expect.poll(scrolls).toBe(0);
});

test('the graph narrowed to an entity fits it and its neighbours to the canvas, clear of what lies over it, and shown whole again stands as the reader had it', async ({
	page,
	context,
}) => {
	const barbara = person('Barbara');
	await signIn(context, barbara);
	await open(page, 'max=graph');
	const view = async () => {
		const { places, zoom } = (await graphDrawn(page))!;
		return { places: places.map((at) => at.map(Math.round)), zoom: Number(zoom.toFixed(2)) };
	};
	const opened = await view();

	await act(page, 3, 'Neighbours only');
	await rests(page, 2);
	expect((await view()).zoom).toBe(1);
	await page.getByRole('button', { name: 'Show all' }).click();
	await rests(page, 6);
	expect(await view()).toEqual(opened);

	// The reader's own view of it, closer and to one side.
	await page.mouse.move(...(await placeOf(page, 1)));
	await page.mouse.wheel(0, -600);
	await rests(page, 6);
	const closer = await view();
	expect(closer.zoom).toBeGreaterThan(1.5);
	await act(page, 3, 'Neighbours only');
	await rests(page, 2);
	expect((await view()).zoom).toBe(1);
	await nodes(page).press('Control+z');
	await rests(page, 6);
	expect(await view()).toEqual(closer);

	// Put back among the other panels meanwhile, it holds no view of the reader's to go back to: the whole is fitted.
	await open(page, 'panel=results&panel=graph');
	const [maximize, restore] = ['Maximize Graph', 'Restore'].map((name) =>
		page.getByRole('button', { name }),
	) as [Locator, Locator];
	/** Press one, which mounts the panel anew: the other takes its place. */
	const mounts = async (press: Locator, then: Locator): Promise<void> => {
		await press.click();
		await expect(then).toBeVisible();
		await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-ready', 'true');
	};
	await mounts(maximize, restore);
	await fits(page, 6);
	await act(page, 3, 'Neighbours only');
	await rests(page, 2);
	await mounts(restore, maximize);
	await rests(page, 2);
	await page.getByRole('button', { name: 'Show all' }).click();
	await fits(page, 6);

	// An entity of twelve neighbours, in a panel hardly wider than the line that says what is shown.
	await fault(page, barbara, '/api/graph/subgraph', 'crowded');
	await open(page, 'panel=results&panel=graph', 80);
	await act(page, 0, 'Neighbours only');
	await rests(page, 13);
	const over = await overCanvas(page);
	const { places } = (await graphDrawn(page))!;
	expect(places.filter(([x, y]) => over.some((o) => meet([x - 8, y - 8, 16, 16], o)))).toEqual([]);
});

test('the camera brings into view the entity just picked and the one the keys are on, and never one the reader drags to the edge or leaves behind', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	const canvas = page.getByTestId('graph-canvas');
	const view = async () => (await graphDrawn(page))!.places.map((at) => at.map(Math.round));
	/** Whether an entity stands within the canvas, clear of its edge. */
	const inView = async (i: number): Promise<boolean> => {
		const [[left, top], { width, height }] = [
			(await graphDrawn(page))!.places[i]!,
			(await canvas.boundingBox())!,
		];
		return Math.min(left, top, width - left, height - top) >= 23;
	};

	// The reader's own view, with the fleet beside the edge its detail opens at.
	const { x, y, width, height } = (await canvas.boundingBox())!;
	await page.mouse.move(x + width / 2, y + height / 2);
	await page.mouse.wheel(0, -400);
	const [left, top] = await placeOf(page, 3);
	const empty: At = [x + 30, y + 130];
	await drag(page, empty, [empty[0] + x + width - 60 - left, empty[1] + y + height / 2 - top]);
	await expect.poll(async () => Math.round((await placeOf(page, 3))[0])).toBe(x + width - 60);
	await page.mouse.click(...(await placeOf(page, 3)));
	// The detail takes the edge from the graph.
	await expect.poll(async () => (await canvas.boundingBox())!.width).toBeLessThan(width);
	await expect.poll(() => inView(3)).toBe(true);
	await rests(page, 6);

	// Dragged to the edge, it stops there, and nothing else has moved.
	const before = await view();
	await drag(page, await placeOf(page, 3), [x + width + 400, y + height / 2]);
	await rests(page, 6);
	const after = await view();
	expect(after.toSpliced(3, 1)).toEqual(before.toSpliced(3, 1));
	expect(after[3]![0]).toBe(Math.round((await canvas.boundingBox())!.width) - 24);

	// Zoomed in far, each entity the keys go to is brought in, however quickly they go.
	await page.mouse.move(x + 200, y + height / 2);
	await page.mouse.wheel(0, -1800);
	await expect.poll(async () => (await graphDrawn(page))?.zoom).toBeGreaterThan(5);
	await nodes(page).focus();
	for (const key of ['Home', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp'])
		await page.keyboard.press(key);
	await rests(page, 6);
	const on = Number((await active(page).getAttribute('aria-posinset')) ?? 0) - 1;
	expect(await inView(on)).toBe(true);

	// The pointer pans from there, though the entity picked before is off the canvas.
	expect(await inView(3)).toBe(false);
	const held = await view();
	await drag(page, empty, [empty[0] + 40, empty[1] + 10]);
	await rests(page, 6);
	expect(await view()).toEqual(held.map(([a, b]) => [a! + 40, b! + 10]));
});

test('the graph takes its keys from the pointer’s press and from its menu, and marks no entity as theirs until one is pressed', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	const pointed = async () => {
		await expect(nodes(page)).toBeFocused();
		await expect(active(page)).toHaveCount(0);
		await expect(nodes(page)).toHaveCSS('box-shadow', 'none');
	};
	const { x, y } = (await page.getByTestId('graph-canvas').boundingBox())!;
	await page.mouse.click(x + 20, y + 120);
	await pointed();
	// Held for the wheel, and no key of the graph's.
	await page.keyboard.press('Control');
	await pointed();
	await act(page, 3, 'Expand');
	await rests(page, 8);
	await pointed();

	await page.keyboard.press('e');
	await rests(page, 6);
	await expect(active(page)).toHaveText('The fleet, Organisation, joined to 1 node here');
	await expect(nodes(page)).not.toHaveCSS('box-shadow', 'none');
});

test('the zoom buttons over the graph answer the keyboard as buttons, not as the graph', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	await page.getByRole('button', { name: 'Zoom in' }).focus();
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('zoom-level')).toHaveText('150%');
	await expect(page.getByRole('complementary')).toHaveCount(0);
});

test('a graph of many relationships draws an arrow only where an entity is pointed at, until the reader zooms in', async ({
	page,
	context,
}) => {
	const barbara = person('Barbara');
	await signIn(context, barbara);
	await fault(page, barbara, '/api/graph/subgraph', 'crowded');
	await page.goto('/datasets/lake~acme%24letters?max=graph');
	await expect(shown(page, 'Graph')).toHaveText('80 entities and 96 relationships');
	await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-ready', 'true');
	await entered(page);
	await rests(page, 80);
	expect(await graphDrawn(page)).toMatchObject({ lit: 0, arrows: 0, relations: [] });

	// The first harbour holds nine, and three have sailed to it.
	await page.mouse.move(...(await placeOf(page, 0)));
	await expect.poll(async () => (await graphDrawn(page))?.lit).toBe(12);
	const { arrows, relations } = (await graphDrawn(page))!;
	expect(arrows).toBe(12);
	// A line says what it is where it is long enough for the word, as some of them are.
	expect(relations).not.toEqual([]);
	expect(['holds', 'sailed to']).toEqual(expect.arrayContaining(relations));

	const zoomIn = page.getByRole('button', { name: 'Zoom in' });
	await zoomIn.click();
	await zoomIn.click();
	await expect.poll(async () => (await graphDrawn(page))?.arrows).toBe(96);
});

test('a legend of two lines covers no entity of a graph at its fit, and no name is written behind it', async ({
	page,
	context,
}) => {
	const barbara = person('Barbara');
	await signIn(context, barbara);
	await fault(page, barbara, '/api/graph/subgraph', 'crowded');
	await page.setViewportSize({ width: 1600, height: 1000 });
	await page.goto('/datasets/lake~acme%24letters?panel=results&panel=graph');
	await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-ready', 'true');
	const legend = page.getByRole('group', { name: 'Types shown' });
	const lines = async (): Promise<number> =>
		new Set(
			(await Promise.all((await legend.getByRole('button').all()).map((b) => b.boundingBox()))).map(
				(b) => b?.y,
			),
		).size;
	await expect.poll(lines).toBe(2);

	const covered = async () => {
		const [drawn, over] = [await graphDrawn(page), await overCanvas(page)];
		if (drawn?.nodes !== 80) return null;
		return {
			entities: drawn.places.filter(([x, y]) => over.some((o) => meet([x - 5, y - 5, 10, 10], o))),
			names: drawn.names.filter((_, i) => over.some((o) => meet(drawn.boxes[i]!, o))),
		};
	};
	await expect.poll(covered).toEqual({ entities: [], names: [] });

	// Dragged until the first harbour stands just over the legend, its name goes to another side of it than under it.
	const [x, y] = await placeOf(page, 0);
	const at = (await legend.boundingBox())!;
	const empty = (await page.getByTestId('graph-canvas').boundingBox())!;
	const [fromX, fromY] = [empty.x + 6, empty.y + 6];
	await drag(page, [fromX, fromY], [fromX + at.x + at.width / 2 - x, fromY + at.y - 16 - y]);
	await expect
		.poll(async () => Math.abs((await placeOf(page, 0))[1] - (at.y - 16)))
		.toBeLessThan(2);
	await expect.poll(async () => (await graphDrawn(page))?.names).toContain('Harbour 0');
	expect((await covered())?.names).toEqual([]);
});

test('Escape ends the picking of where paths lead, wherever the focus is, and only the next one closes the open item', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	await page.getByRole('list', { name: 'Documents' }).getByRole('button').first().click();
	const player = page.getByRole('tab', { name: /^Player/ });
	await expect(player).toBeVisible();
	const search = page.getByRole('combobox', { name: 'Search entities' });
	await search.fill('The fleet');
	await page.getByRole('option', { name: /^The fleet/ }).click();
	await page.getByRole('button', { name: 'Paths from here…' }).click();
	const picking = page.getByText('Paths from The fleet: pick where to');
	await expect(picking).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(picking).toHaveCount(0);
	await expect(player).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(player).toHaveCount(0);
});

test('the rows of what an entity relates to are listed from its detail, lit in the atlas opened after them, and sent to a project', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	await page.mouse.click(...(await placeOf(page, 3)));
	const detail = page.getByRole('complementary', { name: 'The fleet' });
	const related = detail.getByRole('list', { name: 'Related' }).getByRole('listitem');
	await expect(related).toHaveCount(4);
	// Read on from the fleet's own name: "The fleet → came into The harbour".
	await expect(related.filter({ hasText: 'The harbour' })).toHaveText(
		/came into\s*The harbour\s*$/,
	);
	await detail.getByRole('button', { name: 'List their rows' }).click();
	const results = page.getByRole('list', { name: 'Search results' });
	await expect(results.getByRole('listitem')).toHaveCount(4);
	await expect(toolbar(page, 'Results')).toContainText('Graph: related to The fleet');
	await expect(shown(page, 'Results')).toHaveText('4 rows of the graph selection');
	await footer(page, 'Results').getByRole('button', { name: 'Send 4 items to a project' }).click();
	const send = page.getByTestId('send-to-project');
	await expect(send).toContainText('From the graph selection in Letters');
	await page.keyboard.press('Escape');
	await expect(send).toBeHidden();

	await page.getByRole('tab', { name: /^Atlas/ }).click();
	await toolbar(page, 'Atlas').getByRole('button', { name: 'Legend' }).click();
	// The legend's counts are the points lit, as the footer says.
	const legend = page.getByRole('region', { name: 'Legend' });
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 4 results lit');
	await expect.poll(() => summed(legend)).toBe(4);
	// Its entity is let go of too: its detail, its mark and its place in the address.
	await expect(page).toHaveURL(/entity=/);
	await toolbar(page, 'Results').getByRole('button', { name: 'Clear the graph selection' }).click();
	await expect(page).not.toHaveURL(/entity=/);
	await expect(shown(page, 'Atlas')).toHaveText('60 points');
	await expect.poll(() => summed(legend)).toBe(60);
	await legend.getByRole('button', { name: /^Select cluster #0, / }).click();
	await expect(shown(page, 'Atlas')).toHaveText('60 points · 20 selected');
	await expect.poll(() => summed(legend)).toBe(20);
	await page.getByRole('tab', { name: 'Graph' }).click();
	await expect(shown(page, 'Graph')).toBeVisible();
	await expect(detail).toHaveCount(0);
});

test('a selection whose rows were not all found says so beside its count, with why', async ({
	page,
	context,
}) => {
	const who = person('Barbara');
	await signIn(context, who);
	await open(page, 'panel=results&panel=graph');
	await fault(page, who, '/api/graph/rows', 'sampled');
	const [x, y] = await placeOf(page, 3);
	await page.mouse.click(x, y);
	await expect(shown(page, 'Results')).toHaveText('1 row of the graph selection');
	await footer(page, 'Results').getByRole('button', { name: 'Some rows may be missing' }).hover();
	await expect(
		page.getByText(
			'Not all were found: no row of the dataset holds the words of 2 of the 4 passages.',
		),
	).toBeVisible();

	// An entity no row mentions has none to list, which is said as that, and not as a search to word better.
	await fault(page, who, '/api/graph/rows', 'clear');
	await page.getByRole('combobox', { name: 'Search entities' }).fill('Winter');
	await page.getByRole('option', { name: /^Winter/ }).click();
	await expect(shown(page, 'Results')).toHaveText('0 rows of the graph selection');
	await expect(page.locator('[data-dock-panel="results"]')).toContainText(
		/No rows\s*No row of this dataset mentions what you selected in the graph\./,
	);
});

test('the keys of a graph are on the page’s one sheet, which ? opens with the graph focused, and the palette does its acts on the entity selected', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'max=graph');
	await nodes(page).focus();
	await page.keyboard.press('?');
	const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
	const keys = sheet.getByRole('region', { name: 'The Graph' });
	await expect(keys.getByRole('term')).toHaveCount(11);
	await expect(
		keys
			.getByRole('term')
			.filter({ hasText: 'Go forward to the step gone back from' })
			.locator('xpath=following-sibling::dd'),
	).toHaveText(/^\s*Ctrl\+Shift\+Z\s*$/);
	// A key pressed under the sheet is not the graph's.
	await page.keyboard.press('Control+z');
	await sheet.getByRole('heading', { name: 'Keyboard shortcuts' }).click();
	await page.keyboard.press('n');
	await expect(page.getByText(/^Only /)).toHaveCount(0);
	await page.keyboard.press('Escape');
	await expect(sheet).toHaveCount(0);

	const palette = page.getByRole('dialog', { name: 'Go to' });
	const offered = (name: RegExp) => palette.getByRole('option', { name });
	await page.keyboard.press('Control+k');
	await expect(offered(/^Find the paths from the one selected/)).toContainText(
		'nothing in the graph is selected',
	);
	await expect(offered(/^Go back a step on the graph/)).toHaveAttribute('aria-disabled', 'true');
	await page.keyboard.press('Escape');
	// The page takes the pointer again a moment after the palette is gone.
	await expect(palette).toHaveCount(0);
	await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none');

	const [x, y] = await placeOf(page, 3);
	await page.mouse.click(x, y);
	await expect(page.getByRole('complementary', { name: 'The fleet' })).toBeVisible();
	await page.keyboard.press('Control+k');
	await offered(/^Add the neighbours of The fleet to the graph/).click();
	await expect(shown(page, 'Graph')).toHaveText('8 entities and 11 relationships');
	await page.keyboard.press('Control+k');
	await offered(/^Go back a step on the graph/).click();
	await expect(shown(page, 'Graph')).toHaveText('6 entities and 6 relationships');
});

test('a graph offers its keys and its acts for as long as it is drawn, and none while it is read', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	const answer = Promise.withResolvers<void>();
	await page.route('**/api/graph/subgraph?*', async (route) => {
		await answer.promise;
		await route.continue();
	});
	await page.goto('/datasets/lake~acme%24letters?max=graph');
	await expect(page.getByRole('status').filter({ hasText: 'Reading the graph…' })).toBeVisible();
	const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
	const keys = sheet.getByRole('region', { name: 'The Graph' });
	const palette = page.getByRole('dialog', { name: 'Go to' });
	const back = palette.getByRole('option', { name: /^Go back a step on the graph/ });
	await page.keyboard.press('?');
	// Until it has the focus, a key is the dock's.
	await expect(sheet.getByRole('searchbox')).toBeFocused();
	await expect(keys).toHaveCount(0, BEFORE_TIMEOUT);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Control+k');
	await expect(palette.getByRole('combobox')).toBeFocused();
	await expect(back).toHaveCount(0);

	// The palette open lists them as the graph is drawn.
	answer.resolve();
	await expect(back).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(palette).toHaveCount(0);
	await page.keyboard.press('?');
	await expect(keys).toBeVisible();
});

test('a read of the graph the reader has moved on from is ended, nothing is said of it, and the same one asked again is answered', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	const ended = (path: string) =>
		page.waitForEvent('requestfailed', {
			predicate: (request) => request.url().includes(`/api/graph/${path}`),
			...BEFORE_TIMEOUT,
		});
	const failed = page.getByText(/could not be (read|searched)/);
	for (const path of ['paths', 'neighbours']) await page.route(`**/api/graph/${path}?*`, () => {});

	const searched = page.waitForRequest('**/api/graph/paths?*');
	await findPaths(page, 'The harvest', 'The fleet');
	await searched;
	const search = ended('paths');
	await page.getByRole('button', { name: 'Cancel' }).click();
	expect((await search).failure()?.errorText).toBe('net::ERR_ABORTED');

	const grown = page.waitForRequest('**/api/graph/neighbours?*');
	await page.getByRole('button', { name: 'Expand', exact: true }).click();
	await grown;
	// It is said once it has been slow, and for as long as it is waited for.
	const reading = page.getByText('Reading the neighbours of The harvest…');
	await expect(reading).toHaveCount(0);
	await expect(reading).toBeVisible(BEFORE_TIMEOUT);
	const growth = ended('neighbours');
	await nodes(page).focus();
	await page.keyboard.press('n');
	expect((await growth).failure()?.errorText).toBe('net::ERR_ABORTED');
	await expect(reading).toHaveCount(0);
	await expect(page.getByText(/^Only The harvest/)).toBeVisible();
	await expect(failed).toHaveCount(0);

	await page.unrouteAll();
	await page.getByRole('button', { name: 'Show all' }).click();
	await findPaths(page, 'The harvest', 'The fleet');
	await expect(
		page.getByRole('complementary', { name: 'The harvest to The fleet' }).getByRole('status'),
	).toHaveText('1 shortest path, 3 steps.');
});

test('the paths between two entities are listed in words, one is followed over the dimmed rest with its nodes numbered, and its rows are listed', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	await findPaths(page, 'The harvest', 'The fleet');
	const paths = page.getByRole('complementary', { name: 'The harvest to The fleet' });
	await expect(paths.getByRole('status')).toHaveText('1 shortest path, 3 steps.');
	const path = paths.getByRole('button', {
		name: 'Path 1: The harvest counted by The harbour master; The harbour master works at The harbour; The fleet came into The harbour',
	});
	await expect(path).toHaveAttribute('aria-pressed', 'true');
	await expect(path).toHaveText(
		'The harvest → counted by → The harbour master → works at → The harbour ← came into ← The fleet',
	);
	await page.mouse.move(0, 0);
	await expect
		.poll(async () => {
			const drawn = await graphDrawn(page);
			return drawn && { dimmed: drawn.dimmed, lit: drawn.lit, names: drawn.names.toSorted() };
		})
		.toEqual({
			dimmed: 2,
			lit: 3,
			names: ['1. The harvest', '2. The harbour master', '3. The harbour', '4. The fleet'],
		});
	await expect(shown(page, 'Results')).toHaveText('4 rows of the graph selection');

	await paths.getByRole('button', { name: 'Close the paths' }).click();
	await expect.poll(async () => (await graphDrawn(page))?.dimmed).toBe(0);
});

test('a path chosen in the list is brought into view whole, its names clear of the legend and the zoom controls, from wherever the reader had zoomed', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await open(page, 'panel=results&panel=graph');
	const canvas = page.getByTestId('graph-canvas');
	await findPaths(page, 'The harvest', 'The fleet');
	const paths = page.getByRole('complementary', { name: 'The harvest to The fleet' });
	await expect(paths).toBeVisible();

	/** The numbered names that are cut by the canvas's edge or lie behind what is over it, and how many there are. */
	const badlyNamed = async () => {
		const [drawn, on, over] = [
			await graphDrawn(page),
			await canvas.boundingBox(),
			await overCanvas(page),
		];
		if (!drawn || !on) return null;
		const path = drawn.names.flatMap((name, i) => (/^\d\. /.test(name) ? [i] : []));
		const bad = path.filter((i) => {
			const box = drawn.boxes[i]!;
			const [left, top, wide, tall] = box;
			if (left < 0 || top < 0 || left + wide > on.width || top + tall > on.height) return true;
			return over.some((o) => meet(box, o));
		});
		return { named: path.length, bad: bad.map((i) => drawn.names[i]) };
	};
	await expect.poll(badlyNamed).toEqual({ named: 4, bad: [] });

	// Zoomed in towards its left, most of the path lies past the canvas's right edge.
	const { width, height } = (await canvas.boundingBox())!;
	await canvas.hover({ position: { x: width * 0.1, y: height / 2 } });
	await page.mouse.wheel(0, -1200);
	await expect.poll(async () => (await graphDrawn(page))?.zoom).toBeGreaterThan(2);
	await expect.poll(async () => (await badlyNamed())?.named).toBeLessThan(4);
	// The path followed is chosen again: nothing else of the graph changes.
	await paths.getByRole('button', { name: /^Path 1: / }).click();
	await expect.poll(badlyNamed).toEqual({ named: 4, bad: [] });
});

test('two entities nothing joins say there is no path within the bound, each by its name though the graph draws it nowhere, and a search its deadline stopped says that', async ({
	page,
	context,
}) => {
	const who = person('Barbara');
	await signIn(context, who);
	await open(page, 'max=graph');
	await findPaths(page, 'Winter', 'The fleet');
	const said = (name: string) =>
		page.getByRole('complementary', { name, exact: true }).getByRole('status');
	await expect(said('Winter to The fleet')).toHaveText('None within 6 steps.');

	await fault(page, who, '/api/graph/paths', 'stopped');
	await page.getByRole('button', { name: 'Close the paths' }).click();
	await findPaths(page, 'Soundings', 'The fleet');
	await expect(said('Soundings to The fleet')).toHaveText(
		'Not found in time: the search stopped at its limit of 10 s.',
	);

	await fault(page, who, '/api/graph/paths', 'clear');
	await page.getByRole('button', { name: 'Close the paths' }).click();
	await act(page, 5, 'Paths from here…');
	await fault(page, who, '/api/graph/search', 'crowded');
	await page.getByRole('combobox', { name: 'Search entities' }).fill('Harbour 5');
	await page.getByRole('option', { name: /^Harbour 5\b/ }).click();
	await expect(said('Winter to Harbour 5')).toHaveText('None within 6 steps.');
});

test('a graph of tables called anything draws its own node types, and a node’s rows are listed and lit in the atlas', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.goto('/datasets/lake~acme%24maps?panel=results&panel=graph');
	await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-ready', 'true');
	// Two node types, each with a node numbered 1, are two nodes, called in the legend as the description calls them.
	await expect(shown(page, 'Graph')).toHaveText('2 entities and 1 relationship');
	const legend = page.getByRole('group', { name: 'Types shown' });
	await expect(legend.getByRole('button')).toHaveText([/Building\s*1$/, /Place\s*1$/]);

	const search = page.getByRole('combobox', { name: 'Search entities' });
	await search.fill('coast');
	await page.getByRole('option', { name: /^The coast/ }).click();
	await expect(page.getByRole('complementary', { name: 'The coast' })).toBeVisible();
	await expect(page).toHaveURL(/entity=Place%3A1&/);
	await expect(shown(page, 'Results')).toHaveText('1 row of the graph selection');
	await page.getByRole('tab', { name: /^Atlas/ }).click();
	await expect(shown(page, 'Atlas')).toHaveText('24 points · 1 result lit');
});

test('a link naming no node of the graph draws its overview, and says why', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	// Both node types number a node 1, so the key alone, which links once carried, names neither.
	await page.goto('/datasets/lake~acme%24maps?panel=graph&entity=1');
	const why = page.getByRole('status').filter({ hasText: 'The graph’s node was not selected' });
	await expect(why).toContainText('“1”');
	await expect(shown(page, 'Graph')).toHaveText('2 entities and 1 relationship');
	await expect(page).not.toHaveURL(/entity=/);
	await why.getByRole('button', { name: 'Dismiss' }).click();
	await expect(why).toHaveCount(0);

	// With the Graph not open it is said the same, and the results are the dataset's, no selection of none.
	await page.goto('/datasets/lake~acme%24maps?max=results&entity=1');
	await expect(why).toContainText('“1”');
	await expect(
		toolbar(page, 'Results').getByRole('button', { name: 'Clear the graph selection' }),
	).toHaveCount(0);
	await expect(shown(page, 'Results')).not.toContainText('selection');
	await expect(page).not.toHaveURL(/entity=/);

	// A dataset with no graph has no such node either.
	await page.goto('/datasets/lake~acme%24reels?entity=Place%3A1');
	await expect(
		page.getByText(
			'This link’s node of the graph was not selected: this dataset declares no knowledge graph.',
		),
	).toBeVisible();
});
