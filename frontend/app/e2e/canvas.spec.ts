import type { BrowserContext, Locator, Page, Request } from '@playwright/test';
import { AFTER_THE_WAIT_MS, adapterAnswersLate } from './adapter';
import { expect, test, callsOf, person, signIn, watchCsp } from './session';
import { openScreen } from './rail';
import { canvasReading, copyReadings, storeReading } from './readings';
import { EDGE } from './ports';
import { asRecording } from './recording';
import { ipc } from './mock-annotations';
import type { MockIdentity } from './mock-oidc';
import type { Row } from './mock-projects';
import { pixelAt, pixelsIn } from './canvas-pixels';
import { png, type Rgb } from './png';

// The labeling canvas on the built app, drawn by pixi's WebGPU renderer on Chromium's software adapter (the `webgpu`
// project in `playwright.config.ts`) under the app's real CSP. The item is `pages-t1` of the seeded `pages` project
// (`e2e/mock-projects.ts`), claimed by the reader: a 160 × 160 picture signed by the viewer, with a figure box top left
// and a caption box bottom right (`e2e/mock-annotations.ts`). The suite's config sets the autosave an hour off
// (`e2e/app-config.json`), so a test's own save is the only one.

const SIZE = 160;
const UNIT = 'letter-001/0';
const FIGURE = { x: 35, y: 30 };
const CAPTION = { x: 120, y: 120 };
/** The caption's box, a little larger, so its outline is inside. */
const CAPTION_BOX = { x: 86, y: 96, width: 68, height: 48 };
/** The item's name, read off its row and its dataset's declaration: its document's title. */
const NAME = 'A letter from the harbour · page 1';
const CANVAS = `Labeling canvas: ${NAME}`;

async function as(context: BrowserContext, name: string): Promise<MockIdentity> {
	const who = person(name);
	await signIn(context, who);
	return who;
}

/** Wait until the canvas says it takes input (`data-ready`, `aria-busy` off): the picture fitted, the annotations drawn,
 *  the controller attached, and no page transition covering it, during which every press goes to the document root. */
async function ready(page: Page): Promise<void> {
	await expect(page.getByTestId('canvas-region')).toHaveAttribute('data-ready', 'true');
}

/** Open the item's labeling page and wait for the canvas to be ready, and, beside it, for the filmstrip the queue's
 *  read fills: the canvas refits the picture when the strip takes its width, and a click aimed before that lands
 *  beside the shape. */
async function openItem(page: Page): Promise<void> {
	await page.goto('/projects/pages/tasks/pages-t1?project=pages');
	await ready(page);
	await expect(
		page.getByRole('navigation', { name: 'Your claimed items' }).getByRole('link'),
	).toHaveCount(2);
}

/** Plant a fault on one service path for one person (`mock-services.ts`'s `/__fault`). */
async function fault(page: Page, who: MockIdentity, path: string, kind: string): Promise<void> {
	const query = new URLSearchParams({ sub: who.sub, path, kind });
	await page.request.post(`${EDGE}/api/viewer/__fault?${query}`);
}

/** Wait until the picture is fitted to the box the canvas is laid out in now (`data-fitted`): the filmstrip and the
 *  inspector settle after the first fit, and a point read off the box before the refit lands beside the picture. */
async function fitted(page: Page): Promise<void> {
	await expect
		.poll(() =>
			page.getByTestId('image-stage').evaluate((el) => {
				const [w, h] = (el.getAttribute('data-fitted') ?? '').split('x').map(Number);
				const box = el.getBoundingClientRect();
				return Math.abs((w ?? NaN) - box.width) < 1 && Math.abs((h ?? NaN) - box.height) < 1;
			}),
		)
		.toBe(true);
}

/** Where an image point is on the page: the picture is fitted to the canvas and centred. */
async function onScreen(
	page: Page,
	at: { x: number; y: number },
): Promise<{ x: number; y: number }> {
	await ready(page);
	await fitted(page);
	const box = await page.locator('canvas').first().boundingBox();
	if (!box) throw new Error('the canvas has no box: the engine never rendered');
	const scale = Math.min(box.width / SIZE, box.height / SIZE);
	return {
		x: box.x + (box.width - SIZE * scale) / 2 + at.x * scale,
		y: box.y + (box.height - SIZE * scale) / 2 + at.y * scale,
	};
}

async function clickImage(page: Page, at: { x: number; y: number }): Promise<void> {
	const p = await onScreen(page, at);
	await page.mouse.click(p.x, p.y);
}

/** Drag a box with the rectangle tool, between two image points. */
async function drawBox(
	page: Page,
	from: { x: number; y: number },
	to: { x: number; y: number },
): Promise<void> {
	await page.keyboard.press('b');
	const a = await onScreen(page, from);
	const b = await onScreen(page, to);
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y, { steps: 4 });
	await page.mouse.up();
	// The class picker opens on the drawn box; the task's first class.
	await page.getByTestId('class-picker').getByRole('option').first().click();
}

/** The canvas's pixels over an image rectangle, as the renderer drew them (a WebGPU canvas's frame is read from a
 *  screenshot), with the pointer off the canvas so no hover highlight is among them. The rectangle keeps the overlays
 *  drawn over the canvas (the status, the zoom) out of the comparison. */
async function pixels(page: Page, rect = CAPTION_BOX): Promise<Buffer> {
	await page.mouse.move(0, 0);
	const from = await onScreen(page, { x: rect.x, y: rect.y });
	const to = await onScreen(page, { x: rect.x + rect.width, y: rect.y + rect.height });
	return page.screenshot({
		clip: { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y },
	});
}

/** The pixels once the renderer has settled: two reads in a row that match. */
async function settledPixels(page: Page, rect = CAPTION_BOX): Promise<Buffer> {
	let last = await pixels(page, rect);
	await expect
		.poll(async () => {
			const next = await pixels(page, rect);
			const same = Buffer.compare(next, last) === 0;
			last = next;
			return same;
		})
		.toBe(true);
	return last;
}

/** Every annotations call the page makes, as the browser sent it. */
function annotationCalls(page: Page): Request[] {
	const seen: Request[] = [];
	page.on('request', (req) => {
		if (new URL(req.url()).pathname.startsWith('/api/annotator/api/annotations/')) seen.push(req);
	});
	return seen;
}

/** The requests the page sends to ``path`` from now on. */
function calls(page: Page, path: string): Request[] {
	const seen: Request[] = [];
	page.on('request', (req) => {
		if (req.url().includes(path)) seen.push(req);
	});
	return seen;
}

const saved = (page: Page) =>
	page.waitForRequest(
		(req) => req.method() === 'POST' && req.url().includes(`/api/annotations/${UNIT}?`),
	);

test('an item opens on the canvas from its queue, drawn by WebGPU under the CSP, every annotations call naming its project and task', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	const violations = await watchCsp(page);
	const calls = annotationCalls(page);
	await page.goto('/projects/pages');

	await page.getByRole('link', { name: `Annotate ${NAME}` }).click();

	await expect(page).toHaveURL(/\/projects\/pages\/tasks\/pages-t1\?project=pages$/);
	await expect(page.getByTestId('annotate-status')).toContainText('2 annotations');
	await expect(page.getByTestId('image-stage')).toHaveAttribute('data-renderer', 'webgpu');
	const list = page.getByTestId('annotation-list');
	await expect(list).toContainText('figure');
	await expect(list).toContainText('caption');
	await expect(page.getByRole('application', { name: CANVAS })).toBeVisible();
	expect(calls.length).toBeGreaterThan(0);
	for (const call of calls) {
		const url = new URL(call.url());
		expect([...url.searchParams.entries()].toSorted()).toEqual([
			['dataset', 'lake~acme$letters'],
			['project', 'pages'],
			['task', 'pages-t1'],
		]);
		expect(call.headers()['authorization']).toMatch(/^DPoP /);
	}
	expect((await callsOf(page, who)).filter((call) => call.refused !== undefined)).toEqual([]);
	expect(await violations()).toEqual([]);
	// No draft written yet is an answer, not a failure: nothing on the page logs an error (the console guard).
});

test('a GPU adapter that answers with none after the app started: the canvas says so in the atlas’s words, and offers the way back', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	test.slow();
	await adapterAnswersLate(page, AFTER_THE_WAIT_MS, true);
	await page.goto('/projects/pages/tasks/pages-t1?project=pages');

	const refusal = page.getByTestId('canvas-gpu-refusal');
	await expect(refusal).toContainText('WebGPU is required (no GPU adapter available)');
	await expect(refusal.getByRole('link', { name: 'Back to the project' })).toHaveAttribute(
		'href',
		'/projects/pages?project=pages',
	);
	await expect(page.locator('canvas')).toHaveCount(0);
});

test('every tool is chosen from the keyboard, by its hotkey and by its focused button, and `?` lists the keys', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const toolbar = page.getByRole('toolbar', { name: 'Labeling tools' });
	const tools: [string, string][] = [
		['Select', 'v'],
		['Pan', 'h'],
		['Lasso', 'l'],
		['Rectangle', 'b'],
		['Polygon', 'g'],
		['Point', 'd'],
		['Line', 'n'],
		['Pencil (freehand)', 'f'],
		['Brush', 'u'],
		['Magnetic (corner-snap)', 'm'],
	];
	for (const [name, key] of tools) {
		await page.keyboard.press('Escape');
		await page.keyboard.press(key);
		await expect(toolbar.getByRole('button', { name, exact: true })).toHaveAttribute(
			'aria-pressed',
			'true',
		);
	}
	for (const [name] of tools.toReversed()) {
		const button = toolbar.getByRole('button', { name, exact: true });
		await button.focus();
		await page.keyboard.press('Enter');
		await expect(button).toHaveAttribute('aria-pressed', 'true');
	}
	// The canvas is reached by Tab, and shows that it has the focus.
	const region = page.getByRole('application', { name: CANVAS });
	await toolbar.getByRole('button', { name: 'Delete', exact: true }).focus();
	for (let i = 0; i < 20 && !(await region.evaluate((el) => el === document.activeElement)); i++)
		await page.keyboard.press('Tab');
	await expect(region).toBeFocused();
	// The focus ring is one unbroken outline over the picture: a layer above the canvas carries it, so no part of it is
	// painted under the picture.
	const ring = await region.evaluate((el) => {
		const after = getComputedStyle(el, '::after');
		return {
			shadow: after.boxShadow,
			z: after.zIndex,
			inset: [after.top, after.left, after.right, after.bottom],
		};
	});
	expect(ring.shadow).not.toBe('none');
	expect(ring).toMatchObject({ z: '10', inset: ['0px', '0px', '0px', '0px'] });

	await page.keyboard.press('?');
	const help = page.getByRole('dialog', { name: 'Canvas keys' });
	await expect(help).toContainText('Space');
	await expect(help).toContainText('Rectangle');
	await expect(help).toContainText('Ctrl+Z');
});

test('a box, a point, a polygon and a line are drawn from the keyboard alone, counted at once, saved, and read back', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const region = page.getByRole('application', { name: CANVAS });
	await region.focus();
	await expect(page.getByTestId('canvas-cursor')).toBeVisible();
	const press = async (...keys: string[]) => {
		for (const key of keys) await page.keyboard.press(key);
	};

	// A box: Space anchors it at the cursor, the arrows stretch it, Space commits it; the class picker opens on it and
	// its number key gives it a class, which hands the keys back to the canvas.
	await press(
		'b',
		'Space',
		'Shift+ArrowRight',
		'Shift+ArrowRight',
		'Shift+ArrowDown',
		'Space',
		'1',
	);
	// A point where the cursor is.
	await press('d', 'Shift+ArrowLeft', 'Space', '1');
	// A polygon: a vertex per Space, Enter closes it.
	await press(
		'g',
		'Shift+ArrowUp',
		'Space',
		'Shift+ArrowRight',
		'Space',
		'Shift+ArrowDown',
		'Space',
		'Enter',
		'1',
	);
	// A line, held from one Space to the next.
	await press('n', 'Shift+ArrowLeft', 'Space', 'Shift+ArrowLeft', 'Shift+ArrowLeft', 'Space', '1');
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(6);
	await expect(page.getByTestId('annotate-status')).toContainText('6 annotations');

	const save = saved(page);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as { inserts: { shape_type: string }[] };
	expect(body.inserts.map((i) => i.shape_type)).toEqual([
		'bbox',
		'keypoint',
		'polygon',
		'polyline',
	]);
	await expect(page.getByTestId('canvas-notice')).toHaveText('Annotations saved');

	await page.reload();
	await expect(page.getByTestId('annotate-status')).toContainText('6 annotations');
});

test('a point and a line read back from the service are drawn as a point and a line', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	// The point's marker, and the corner of the line's bounding box, which a line leaves empty and a box would not.
	const POINT = { x: 100, y: 30 };
	const dot = { x: POINT.x - 3, y: POINT.y - 3, width: 6, height: 6 };
	const corner = { x: 139, y: 54, width: 9, height: 9 };
	const dotBefore = await settledPixels(page, dot);
	const cornerBefore = await settledPixels(page, corner);
	await page.keyboard.press('d');
	await clickImage(page, POINT);
	await page.keyboard.press('1');
	await page.keyboard.press('n');
	const from = await onScreen(page, { x: 110, y: 60 });
	const to = await onScreen(page, { x: 145, y: 25 });
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 5 });
	await page.mouse.up();
	await page.keyboard.press('1');
	const save = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await save;

	await page.reload();
	await expect(page.getByTestId('annotate-status')).toContainText('4 annotations');
	expect(
		Buffer.compare(await settledPixels(page, dot), dotBefore),
		'the point has no marker',
	).not.toBe(0);
	expect(
		Buffer.compare(await settledPixels(page, corner), cornerBefore),
		'the line is drawn as a box',
	).toBe(0);
});

test('a box drawn with the mouse is saved and read back after a reload, and the history lists the save and travels to the one before', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const history = page.getByTestId('version-history');
	await history.getByRole('button', { name: 'History' }).click();
	await expect(history.getByRole('button', { name: /^v\d/ })).toHaveCount(1);
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);

	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-notice')).toHaveText('Annotations saved');
	// The open panel reads the history again once the save lands: the new save is the current one, and who made it.
	await expect(history.getByRole('button', { name: /^v\d/ })).toHaveText([
		/^v2.*· current.+3$/,
		/^v1.*2$/,
	]);
	await history.getByRole('button', { name: /^v1/ }).click();
	await expect(history).toContainText('vs current: +1 −0 ~0');
	await page.reload();
	await expect(page.getByTestId('annotate-status')).toContainText('3 annotations');
});

test('the item’s labels are one layer of the page’s store: an unsaved box is drawn over it, and a save moves it to the revision it wrote from the rows that changed, never reading the rest again', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const seen = calls(page, `/api/annotations/${UNIT}?`);
	const sinces = () =>
		seen
			.filter((req) => req.method() === 'GET')
			.map((req) => new URL(req.url()).searchParams.get('since'));
	await page.goto('/projects/pages/tasks/pages-t1?project=pages&perf=1');
	await ready(page);
	const layers = async () => (await storeReading(page)).kinds['labels'] ?? 0;
	expect(await layers()).toBe(1);

	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);
	// The box is the canvas's own delta: nothing was read or written for it, and the layer is the one read at opening.
	expect(sinces()).toEqual([null]);
	expect(await layers()).toBe(1);

	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-notice')).toHaveText('Annotations saved');
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);
	await expect(page.getByTestId('annotate-status')).toContainText('3 annotations');
	// One read of the whole work, at opening; after the save only the rows changed since the revision held.
	expect(sinces()).toEqual([null, '1']);
	// The layer moved: the store holds one entry of the item's labels, at the revision the save wrote.
	expect(await layers()).toBe(1);
	await page.reload();
	await expect(page.getByTestId('annotate-status')).toContainText('3 annotations');
});

test('an edit made while a save is in flight, or while its reload is, survives it, and is the next save’s', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	let releaseReload: () => void = () => {};
	const reloadHeld = new Promise<void>((resolve) => (releaseReload = resolve));
	let posted = false;
	let reloading: () => void = () => {};
	const reloadAsked = new Promise<void>((resolve) => (reloading = resolve));
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() === 'POST') {
			posted = true;
			await held;
		} else if (posted) {
			reloading();
			await reloadHeld;
		}
		await route.continue();
	});
	await drawBox(page, { x: 70, y: 60 }, { x: 85, y: 80 });
	const first = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await first;
	// The save is held at the door; meanwhile a second box.
	await drawBox(page, { x: 100, y: 60 }, { x: 115, y: 80 });
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(4);
	release();
	// The save landed and its reload of the rows is held; meanwhile a third box.
	await reloadAsked;
	await drawBox(page, { x: 130, y: 60 }, { x: 145, y: 80 });
	const reloaded = page.waitForResponse(
		(res) => res.request().method() === 'GET' && res.url().includes(`/api/annotations/${UNIT}?`),
	);
	releaseReload();
	await reloaded;

	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(5);
	await page.unroute(`**/api/annotations/${UNIT}?*`);
	const second = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await second).postDataJSON() as { inserts: { x: number }[] };
	expect(body.inserts.map((i) => Math.round(i.x))).toEqual([100, 130]);
});

test('a save by the item’s annotator appears on a reviewer’s open canvas, and a save that lands on unsaved edits keeps them and says so, until Save puts them on the changed item', async ({
	consoleGuard,
	page,
	context,
	browser,
}) => {
	const annotator = await as(context, 'Annotator');
	const theirs = await browser.newContext();
	const reviewer = await as(theirs, 'Reviewer');
	const joined = await page.request.post(
		`${EDGE}/api/viewer/__join?${new URLSearchParams({ sub: reviewer.sub, of: annotator.sub })}`,
	);
	expect(joined.ok()).toBe(true);
	const other = await theirs.newPage();
	await other.goto('/projects/pages/tasks/pages-t1?project=pages');
	await ready(other);
	await expect(other.getByTestId('annotate-status')).toContainText('2 annotations');
	await openItem(page);
	const list = page.getByTestId('annotation-list').getByRole('button');
	const save = page.getByRole('button', { name: 'Save', exact: true });

	// The annotator's save is read by the reviewer's canvas, which nobody reloads.
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await save.click();
	await expect(page.getByTestId('canvas-notice')).toHaveText('Annotations saved');
	await expect(other.getByTestId('annotate-status')).toContainText('3 annotations');
	await expect(other.getByTestId('canvas-notice')).toHaveText(
		'This item was changed elsewhere: its work was read again.',
	);

	// A save lands elsewhere (it removes the item's one proposal, the caption) while the annotator holds a relation to
	// the caption and a box they have not saved: both stay, nothing is read over them, and the canvas says so. The
	// reviewer's canvas reads the save.
	await page.keyboard.press('v');
	await list.filter({ hasText: 'figure' }).first().click();
	await page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' }).click();
	await clickImage(page, CAPTION);
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(1);
	await page.keyboard.press('Escape');
	await drawBox(page, { x: 100, y: 80 }, { x: 140, y: 110 });
	await expect(list).toHaveCount(4);
	const elsewhere = await page.request.post(
		`${EDGE}/api/viewer/__work?${new URLSearchParams({ sub: annotator.sub, task: 'pages-t1', change: 'remove-proposals', told: '1' })}`,
	);
	expect(elsewhere.ok()).toBe(true);
	await expect(page.getByTestId('canvas-notice')).toHaveText(
		'This item was changed elsewhere. Your edits are still here, unsaved: press Save to put them on the changed item.',
	);
	await expect(list).toHaveCount(4);
	await expect(other.getByTestId('annotate-status')).toContainText('2 annotations');

	// Save is refused as stale, the door's own answer: the changed item is read (the caption is gone from it), the box
	// is put back on it, unsaved, and the relation, whose caption is gone, is said not to have been kept.
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/api\/annotations\//,
		'the spec saves on a revision another save moved: the door refuses it as stale',
	);
	const refused = page.waitForResponse(
		(res) => res.request().method() === 'POST' && res.url().includes(`/api/annotations/${UNIT}?`),
	);
	await save.click();
	expect((await refused).status()).toBe(409);
	await expect(page.getByTestId('canvas-notice')).toHaveText(
		'This item was changed elsewhere: it was read again and your edits were put back on it, unsaved. Check them, then press Save. 1 relation you drew names a shape that is gone and was not kept.',
	);
	await expect(list).toHaveCount(3);
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(0);
	const landed = saved(page);
	await save.click();
	const body = (await landed).postDataJSON() as { inserts: { x: number; y: number }[] };
	expect(body.inserts.map((i) => [Math.round(i.x), Math.round(i.y)])).toEqual([[100, 80]]);
	await expect(page.getByTestId('canvas-notice')).toHaveText('Annotations saved');
	await expect(other.getByTestId('annotate-status')).toContainText('3 annotations');
	await theirs.close();
});

test('a save whose answer was lost is found on the item when the next is refused as stale, and is not sent again', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_FAILED',
		/\/api\/annotator\/api\/annotations\//,
		'the spec drops the answer of a save the door took',
	);
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/api\/annotations\//,
		'the next save is built on the revision the lost one moved: the door refuses it as stale',
	);
	await as(context, 'Annotator');
	await openItem(page);
	const list = page.getByTestId('annotation-list').getByRole('button');
	const save = page.getByRole('button', { name: 'Save', exact: true });
	const notice = page.getByTestId('canvas-notice');
	let dropped = false;
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() !== 'POST' || dropped) return route.continue();
		dropped = true;
		// The door takes the save; its answer never reaches the canvas.
		await route.fetch();
		await route.abort();
	});
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await expect(list).toHaveCount(3);
	await save.click();
	// The save that landed is told to this canvas as any save of the item is, and its box is still unsaved here.
	await expect(notice).toHaveText(
		'This item was changed elsewhere. Your edits are still here, unsaved: press Save to put them on the changed item.',
	);

	const refused = page.waitForResponse(
		(res) => res.request().method() === 'POST' && res.url().includes(`/api/annotations/${UNIT}?`),
	);
	await save.click();
	expect((await refused).status()).toBe(409);
	await expect(notice).toHaveText('This item was read again: your edits were already saved on it.');
	await expect(list).toHaveCount(3);

	// Nothing of the lost save is left to send: the next save carries the next box alone, and lands.
	await drawBox(page, { x: 100, y: 80 }, { x: 140, y: 110 });
	const next = saved(page);
	await save.click();
	const body = (await next).postDataJSON() as { inserts: { y: number }[] };
	expect(body.inserts.map((i) => Math.round(i.y))).toEqual([80]);
	await expect(notice).toHaveText('Annotations saved');
	await expect(list).toHaveCount(4);
});

test('a burst of changes reads the open item’s walk once; an item that cannot be read again keeps its canvas and unsaved edits; and one that stops taking edits keeps them on screen and says they cannot be saved', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		502,
		/\/api\/annotator\/tasks\/pages-t1$/,
		'the spec fails the read of the open item',
	);
	const who = await as(context, 'Annotator');
	await openItem(page);
	const hook = (name: string, params: [string, string][]) =>
		page.request.post(
			`${EDGE}/api/viewer/${name}?${new URLSearchParams([['sub', who.sub], ...params])}`,
		);
	const isWalk = (url: string): boolean =>
		url.includes('/api/annotator/projects/pages/tasks?') && url.includes('around=pages-t1');
	const walks: string[] = [];
	page.on('request', (req) => {
		if (req.method() === 'GET' && isWalk(req.url())) walks.push(req.url());
	});

	// A bulk action elsewhere tells one change per item, at once: the walk is read once for both.
	const walked = page.waitForResponse((res) => isWalk(res.url()));
	expect(
		(
			await hook('__reclaim', [
				['task', 'pages-t1'],
				['task', 'pages-t2'],
			])
		).ok(),
	).toBe(true);
	await walked;
	expect(walks).toHaveLength(1);

	const list = page.getByTestId('annotation-list').getByRole('button');
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await expect(list).toHaveCount(3);

	// Someone else takes the item, and the read of it that follows reaches no answer: the canvas and the box stay.
	await page.route('**/api/annotator/tasks/pages-t1', (route) =>
		route.fulfill({ status: 502, json: { detail: 'the annotator is restarting' } }),
	);
	const unread = page.waitForResponse(
		(res) => res.url().endsWith('/api/annotator/tasks/pages-t1') && res.status() === 502,
	);
	expect((await hook('__taken', [['task', 'pages-t1']])).ok()).toBe(true);
	await unread;
	await expect(page.getByTestId('live-behind')).toContainText('the annotator is restarting');
	await expect(list).toHaveCount(3);

	// The stream is cut and opens again, so the page reads everything again, and now reaches the item: it is someone
	// else's. The box is still on screen, and the canvas says it cannot be saved.
	await page.unroute('**/api/annotator/tasks/pages-t1');
	await hook('__live-cut', []);
	const notice = page.getByTestId('canvas-notice');
	await expect(notice).toContainText(
		'This item no longer takes your edits, so the ones you had not saved cannot be saved. They are still shown here.',
	);
	await expect(page.getByTestId('live-behind')).toHaveCount(0);
	await expect(list).toHaveCount(3);

	// Leaving is stopped once, to say what leaving discards; the next try leaves.
	const exit = page.getByRole('link', { name: "Back to the project's queue" });
	await exit.click();
	await expect(notice).toContainText('Leave again to discard them.');
	await expect(page).toHaveURL(/\/tasks\/pages-t1\?/);
	await exit.click();
	await expect(page).toHaveURL(/\/projects\/pages(\?|$)/);
});

test('leaving an item saves it first, and a save that fails keeps the person on it', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/api\/annotations\//,
		'the test fails the save with a 503',
	);
	const who = await as(context, 'Annotator');
	await openItem(page);
	const next = page
		.getByRole('navigation', { name: 'Your labeling queue' })
		.getByRole('link', { name: 'Next item' });
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);

	await fault(page, who, `/api/annotations/${UNIT}`, 'fail');
	const refused = page.waitForResponse(
		(res) => res.request().method() === 'POST' && res.status() === 503,
	);
	await next.click();
	await refused;
	await expect(page.getByTestId('canvas-notice')).toContainText('so you stayed on this item');
	await expect(page).toHaveURL(/\/tasks\/pages-t1\?/);

	await fault(page, who, `/api/annotations/${UNIT}`, 'clear');
	const save = saved(page);
	await next.click();
	await save;
	await expect(page).toHaveURL(/\/tasks\/pages-t2\?/);
	await page.goBack();
	await expect(page.getByTestId('annotate-status')).toContainText('3 annotations');
});

test('a submit whose save failed says so, and a later save that lands takes the refusal away', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/api\/annotations\//,
		'the test fails the save with a 503',
	);
	const who = await as(context, 'Annotator');
	await openItem(page);
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);
	// The item's one proposal is kept first, so the item is offered for submitting.
	await page.getByTestId('keep-all-proposals').click();

	await fault(page, who, `/api/annotations/${UNIT}`, 'fail');
	await page.getByTestId('task-submit').click();
	await expect(page.getByTestId('task-failure')).toContainText('Not submitted:');
	await expect(page.getByTestId('canvas-notice')).toContainText('Save failed:');

	await fault(page, who, `/api/annotations/${UNIT}`, 'clear');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-notice')).toHaveText('Annotations saved');
	await expect(page.getByTestId('task-failure')).toHaveCount(0);
});

test('a save refused because the session ended keeps the edits through signing in again', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		401,
		/\/api\/annotator\/api\/annotations\//,
		'the test ends the session before the save',
	);
	const who = await as(context, 'Annotator');
	await openItem(page);
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await fault(page, who, `/api/annotations/${UNIT}`, 'unauthorized-write');

	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const notice = page.getByTestId('canvas-notice');
	await expect(notice).toContainText('Your session ended, so nothing was saved');
	await fault(page, who, `/api/annotations/${UNIT}`, 'clear');
	await page.getByTestId('session-prompt').getByRole('button', { name: 'Sign in again' }).click();

	await expect(page).toHaveURL(/\/tasks\/pages-t1\?project=pages$/);
	await expect(notice).toHaveText('Your unsaved edits are back. Save to keep them.');
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);
	const save = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await save).postDataJSON() as { inserts: unknown[] };
	expect(body.inserts).toHaveLength(1);
});

test('a service that refuses the session the person just signed in again for is said, without sending them round in a loop', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(401, /\/api\/annotator\//, 'the test’s service refuses the session');
	const who = await as(context, 'Annotator');
	// An expired session as the annotator refuses it: at every door of its, the task's and the project's alike.
	await fault(page, who, '*', 'unauthorized');
	const authorizations: string[] = [];
	page.on('request', (req) => {
		if (new URL(req.url()).pathname === '/oidc/auth') authorizations.push(req.url());
	});

	await page.goto('/projects/pages/tasks/pages-t1?project=pages');
	await expect(page.getByTestId('task-signin')).toBeVisible();
	await page.getByTestId('session-prompt').getByRole('button', { name: 'Sign in again' }).click();

	await expect(page.getByTestId('session-failed')).toContainText(
		'You signed in again, and the annotator still refuses your sign-in.',
	);
	await expect(page.getByTestId('session-prompt')).toHaveCount(0);
	await expect(page).toHaveURL(/\/tasks\/pages-t1\?project=pages$/);
	// The app's own sign-in and the one the person asked for: none after.
	expect(authorizations).toHaveLength(2);
});

test('a layer hidden is gone from the canvas, and shown again is back', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const shown = await settledPixels(page);

	await page.getByRole('button', { name: 'Hide layer caption' }).click();
	await expect(page.getByRole('button', { name: 'Show layer caption' })).toBeVisible();
	await expect.poll(async () => Buffer.compare(await pixels(page), shown)).not.toBe(0);

	await page.getByRole('button', { name: 'Show layer caption' }).click();
	await expect(page.getByRole('button', { name: 'Hide layer caption' })).toBeVisible();
	await expect.poll(async () => Buffer.compare(await pixels(page), shown)).toBe(0);
});

test('a deleted annotation leaves the canvas at once, and its neighbour stays', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const detail = page.getByTestId('annotation-detail');
	// The baseline is taken after the same select and deselect the delete makes, so only the delete differs.
	await clickImage(page, CAPTION);
	await expect(detail).toContainText('caption');
	await page.keyboard.press('Escape');
	const before = await settledPixels(page);

	await clickImage(page, CAPTION);
	await expect(detail).toContainText('caption');
	await page.keyboard.press('Delete');
	await expect(page.getByTestId('annotation-list')).not.toContainText('caption');
	await page.keyboard.press('Escape');
	await expect.poll(async () => Buffer.compare(await pixels(page), before)).not.toBe(0);

	// Where the caption was, the canvas offers nothing; the figure it still offers.
	await clickImage(page, CAPTION);
	await expect(detail).toHaveCount(0);
	await clickImage(page, FIGURE);
	await expect(detail).toContainText('figure');
});

/** A row of the item's work, its class and status settled. */
const shape = (row: Row): Row => ({ polygon: [], status: 'accepted', source: 'human', ...row });

/**
 * Open the item with `work` as its rows, each placed knowing how many CSS pixels an image unit is on the canvas (the
 * picture's fit, read from a first opening). Answers where an image point is on the page, and that scale.
 */
async function openWith(
	page: Page,
	work: (scale: number) => Row[],
): Promise<{ at: (point: { x: number; y: number }) => Promise<{ x: number; y: number }> }> {
	await openItem(page);
	const origin = await onScreen(page, { x: 0, y: 0 });
	const scale = ((await onScreen(page, { x: SIZE, y: 0 })).x - origin.x) / SIZE;
	const rows = work(scale);
	await page.route(`**/api/annotator/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		await route.fulfill({
			body: Buffer.from(ipc(rows, [])),
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '1',
			},
		});
	});
	await page.reload();
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(rows.length);
	return { at: (point) => onScreen(page, point) };
}

/** A click `dx`, `dy` CSS pixels off an image point. */
async function clickOff(
	page: Page,
	at: { x: number; y: number },
	dx: number,
	dy: number,
): Promise<void> {
	await page.mouse.click(at.x + dx, at.y + dy);
}

test('Alt+click goes through the shapes under the pointer smallest first, the lasso highlights every shape it goes round, and the pointer over a shape is a hand', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const detail = page.getByTestId('annotation-detail');
	// A caption drawn inside the figure (10, 10 to 60, 50): the second class, by its key.
	await page.keyboard.press('b');
	const from = await onScreen(page, { x: 20, y: 20 });
	const to = await onScreen(page, { x: 30, y: 30 });
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.mouse.up();
	await page.keyboard.press('2');
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);
	await page.keyboard.press('v');
	await page.keyboard.press('Escape');

	const inBoth = await onScreen(page, { x: 25, y: 25 });
	const altClick = async () => {
		await page.keyboard.down('Alt');
		await page.mouse.click(inBoth.x, inBoth.y);
		await page.keyboard.up('Alt');
	};
	await altClick();
	await expect(detail).toContainText('caption');
	await altClick();
	await expect(detail).toContainText('figure');
	await altClick();
	await expect(detail).toContainText('caption');
	await page.keyboard.press('Escape');

	// The pointer over a shape is a hand, and over the bare picture an arrow.
	// The labels' canvas, above the picture's, takes the pointer and shows its cursor.
	const canvas = page.getByTestId('image-stage-labels');
	const cursor = () => canvas.evaluate((el) => getComputedStyle(el).cursor);
	const caption = await onScreen(page, CAPTION);
	await page.mouse.move(caption.x, caption.y);
	await expect.poll(cursor).toBe('pointer');
	const bare = await onScreen(page, { x: 80, y: 75 });
	await page.mouse.move(bare.x, bare.y);
	await expect.poll(cursor).toBe('default');

	// A lasso round the whole picture selects every shape: each is drawn highlighted.
	const FIGURE_BOX = { x: 6, y: 6, width: 58, height: 48 };
	const figureBefore = await settledPixels(page, FIGURE_BOX);
	const captionBefore = await settledPixels(page);
	await page.keyboard.press('l');
	const corners = [
		{ x: 2, y: 2 },
		{ x: 158, y: 2 },
		{ x: 158, y: 158 },
		{ x: 2, y: 158 },
	];
	const first = await onScreen(page, corners[0]!);
	await page.mouse.move(first.x, first.y);
	await page.mouse.down();
	for (const corner of [...corners.slice(1), corners[0]!]) {
		const p = await onScreen(page, corner);
		await page.mouse.move(p.x, p.y, { steps: 6 });
	}
	await page.mouse.up();
	await expect
		.poll(async () => Buffer.compare(await pixels(page, FIGURE_BOX), figureBefore))
		.not.toBe(0);
	await expect.poll(async () => Buffer.compare(await pixels(page), captionBefore)).not.toBe(0);
});

// The pick tolerance is 5 CSS pixels at any pixel ratio: these picks run on a display of ratio 2, where the stage's
// scale (CSS pixels to an image unit) and the pointer's position (CSS pixels) both stay in CSS pixels.
test.describe('on a display of pixel ratio 2', () => {
	test.use({ deviceScaleFactor: 2 });

	test('a click 4 pixels off a line selects it', async ({ page, context }) => {
		await as(context, 'Annotator');
		const { at } = await openWith(page, () => [
			shape({
				id: 'l',
				shape_type: 'polyline',
				x: 40,
				y: 80,
				width: 80,
				height: 0,
				polygon: [40, 80, 120, 80],
				label: 'caption',
			}),
		]);
		await clickOff(page, await at({ x: 80, y: 80 }), 0, -4);
		await expect(page.getByTestId('detail-name')).toContainText('polyline');
	});

	test('a click 4 pixels off a keypoint selects it', async ({ page, context }) => {
		await as(context, 'Annotator');
		const { at } = await openWith(page, () => [
			shape({
				id: 'k',
				shape_type: 'keypoint',
				x: 80,
				y: 80,
				width: 0,
				height: 0,
				label: 'caption',
			}),
		]);
		await clickOff(page, await at({ x: 80, y: 80 }), 4, 0);
		await expect(page.getByTestId('detail-name')).toContainText('keypoint');
	});

	test('a click 4 pixels off a box 3 pixels wide selects it', async ({ page, context }) => {
		await as(context, 'Annotator');
		let side = 0;
		const { at } = await openWith(page, (scale) => {
			side = 3 / scale;
			return [
				shape({
					id: 's',
					shape_type: 'bbox',
					x: 80,
					y: 80,
					width: side,
					height: side,
					label: 'caption',
				}),
			];
		});
		await clickOff(page, await at({ x: 80, y: 80 + side / 2 }), -4, 0);
		await expect(page.getByTestId('detail-name')).toContainText('bbox');
	});

	test('a shape that contains the click wins over a box 4 pixels away', async ({
		page,
		context,
	}) => {
		await as(context, 'Annotator');
		let gap = 0;
		let side = 0;
		const { at } = await openWith(page, (scale) => {
			gap = 2 / scale;
			side = 3 / scale;
			return [
				shape({
					id: 'region',
					shape_type: 'polygon',
					x: 20,
					y: 20,
					width: 60,
					height: 60,
					polygon: [20, 20, 80, 20, 80, 80, 20, 80, 20, 50],
					label: 'figure',
				}),
				// A box 3 pixels wide, 2 pixels past the region's right edge.
				shape({
					id: 'small',
					shape_type: 'bbox',
					x: 80 + gap,
					y: 50 - side / 2,
					width: side,
					height: side,
					label: 'caption',
				}),
			];
		});
		// 2 pixels inside the region's edge, so 4 from the box.
		await clickOff(page, await at({ x: 80 - gap, y: 50 }), 0, 0);
		await expect(page.getByTestId('detail-name')).toContainText('polygon');
	});

	test('a click on a baseline inside a region selects the baseline', async ({ page, context }) => {
		await as(context, 'Annotator');
		const { at } = await openWith(page, () => [
			shape({
				id: 'region',
				shape_type: 'polygon',
				x: 20,
				y: 40,
				width: 120,
				height: 80,
				polygon: [20, 40, 140, 40, 140, 120, 20, 120, 20, 80],
				label: 'figure',
			}),
			shape({
				id: 'line',
				shape_type: 'baseline',
				x: 40,
				y: 80,
				width: 80,
				height: 0,
				polygon: [40, 80, 120, 80],
				label: 'caption',
			}),
		]);
		await clickOff(page, await at({ x: 80, y: 80 }), 0, 0);
		await expect(page.getByTestId('detail-name')).toContainText('baseline');
	});
});

/** The edges of what the page drew inside `clip` (CSS pixels, at a pixel ratio of 1) that `before` did not show, each
 *  to a fraction of a pixel: the first and last column and row that changed, less the share of it the edge left bare. */
async function drawnEdges(
	page: Page,
	clip: { x: number; y: number; width: number; height: number },
	before: Buffer,
): Promise<{ left: number; right: number; top: number; bottom: number }> {
	const after = await page.screenshot({ clip });
	const edges = await page.evaluate(
		async ([a, b]) => {
			const read = async (bytes: readonly number[]) => {
				const bitmap = await createImageBitmap(
					new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
				);
				const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
				if (!context) throw new Error('no 2D context');
				context.drawImage(bitmap, 0, 0);
				return context.getImageData(0, 0, bitmap.width, bitmap.height);
			};
			const [was, now] = [await read(a), await read(b)];
			const { width, height } = now;
			const columns = new Array<number>(width).fill(0);
			const rows = new Array<number>(height).fill(0);
			for (let y = 0; y < height; y += 1)
				for (let x = 0; x < width; x += 1) {
					const i = (y * width + x) * 4;
					let change = 0;
					for (let c = 0; c < 3; c += 1)
						change = Math.max(change, Math.abs((now.data[i + c] ?? 0) - (was.data[i + c] ?? 0)));
					columns[x] = Math.max(columns[x]!, change);
					rows[y] = Math.max(rows[y]!, change);
				}
			const full = Math.max(...columns);
			const span = (line: number[]) => {
				const first = line.findIndex((v) => v > full * 0.05);
				const last = line.findLastIndex((v) => v > full * 0.05);
				return [first + 1 - line[first]! / full, last + line[last]! / full] as const;
			};
			const [left, right] = span(columns);
			const [top, bottom] = span(rows);
			return { left, right, top, bottom };
		},
		[[...before], [...after]] as const,
	);
	return {
		left: clip.x + edges.left,
		right: clip.x + edges.right,
		top: clip.y + edges.top,
		bottom: clip.y + edges.bottom,
	};
}

/** Open the item with the rows `holding()` answers at each load, and wait until its picture is still. */
async function openHolding(page: Page, holding: () => Row[]): Promise<void> {
	await page.route(`**/api/annotator/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		await route.fulfill({
			body: Buffer.from(ipc(holding(), [])),
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '1',
			},
		});
	});
	await openItem(page);
}

test('the pointer over a box and a click on it reach 5 pixels past what is drawn of it on every side, and no further', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const BOX = { x: 60, y: 60, width: 40, height: 40 };
	let rows: Row[] = [];
	await openHolding(page, () => rows);
	const from = await onScreen(page, { x: BOX.x - 20, y: BOX.y - 20 });
	const to = await onScreen(page, { x: BOX.x + BOX.width + 20, y: BOX.y + BOX.height + 20 });
	const clip = { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y };
	await page.mouse.move(0, 0);
	const bare = await page.screenshot({ clip });
	rows = [shape({ id: 'b', shape_type: 'bbox', ...BOX, label: 'caption' })];
	await page.reload();
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(1);
	await ready(page);
	await fitted(page);
	await page.mouse.move(0, 0);
	const drawn = await drawnEdges(page, clip, bare);
	const middle = { x: (drawn.left + drawn.right) / 2, y: (drawn.top + drawn.bottom) / 2 };
	// The labels' canvas, above the picture's, takes the pointer and shows its cursor.
	const canvas = page.getByTestId('image-stage-labels');
	// What the pointer shows at a point and whether a click there selects the box; Escape lets it go again.
	const probe = async (x: number, y: number): Promise<[string, boolean]> => {
		await page.mouse.move(x, y);
		const cursor = await canvas.evaluate((el) => getComputedStyle(el).cursor);
		await page.mouse.click(x, y);
		const selected = (await page.getByTestId('detail-name').count()) > 0;
		await page.keyboard.press('Escape');
		await page.mouse.move(0, 0);
		return [cursor, selected];
	};
	// A pixel inside the band and a pixel past it, on each side: an edge's place is read to within half a pixel of what
	// the rasterizer drew (measured 2026-12-05 on the suite's software adapter: a stroke's edges 0.2 to 0.5 px off where
	// their geometry puts them).
	const points: Record<string, [number, number][]> = {
		left: [
			[drawn.left - 4, middle.y],
			[drawn.left - 6, middle.y],
		],
		right: [
			[drawn.right + 4, middle.y],
			[drawn.right + 6, middle.y],
		],
		top: [
			[middle.x, drawn.top - 4],
			[middle.x, drawn.top - 6],
		],
		bottom: [
			[middle.x, drawn.bottom + 4],
			[middle.x, drawn.bottom + 6],
		],
	};
	const found: Record<string, [string, boolean][]> = {};
	for (const [side, [inside, past]] of Object.entries(points))
		found[side] = [await probe(...inside!), await probe(...past!)];
	const band: [string, boolean][] = [
		['pointer', true],
		['default', false],
	];
	expect({ drawn, found }).toEqual({
		drawn,
		found: { left: band, right: band, top: band, bottom: band },
	});
});

test('a relation is drawn by two picks, undone and redone, and saved on its own into the task’s work', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	const rail = page.getByTestId('relations-panel');
	await rail.getByRole('button', { name: 'caption_of' }).click();
	await expect(page.getByTestId('link-hint')).toContainText('target');
	await clickImage(page, CAPTION);
	const links = page.getByRole('button', { name: 'Remove this link' });
	await expect(links).toHaveCount(1);

	await page.keyboard.press('Control+z');
	await expect(links).toHaveCount(0);
	await page.keyboard.press('Control+Shift+z');
	await expect(links).toHaveCount(1);

	// The link alone is an edit: the save carries the item's links, and nothing else changed.
	const save = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await save).postDataJSON() as {
		links: { name: string; from_shape: string; to_shape: string }[];
		inserts: unknown[];
		edits: unknown[];
	};
	expect([body.links, body.inserts, body.edits]).toEqual([
		[{ name: 'caption_of', from_shape: 'fig-1', to_shape: 'cap-1' }],
		[],
		[],
	]);
	await expect(page.getByTestId('canvas-notice')).toHaveText('Annotations saved');

	// Reopened, the task shows its link, read back with its rows.
	await page.reload();
	await expect(page.getByTestId('annotate-status')).toContainText('2 annotations');
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(1);
});

test('the item’s choices toggle as tag rows, which ride the save', async ({ page, context }) => {
	await as(context, 'Annotator');
	await openItem(page);
	const letter = page.getByTestId('classification-bar').getByRole('button', { name: 'letter' });
	await letter.click();
	await expect(letter).toHaveAttribute('aria-pressed', 'true');
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);
	// The tag's inspector names its class among the item's tag classes, and offers no conversion of a geometry it has not.
	await page.getByTestId('annotation-list').getByRole('button', { name: 'letter kept' }).click();
	await expect(
		page.getByTestId('class-chips').getByRole('button', { name: /letter/, pressed: true }),
	).toBeVisible();
	await expect(page.getByRole('button', { name: 'Convert to polygon' })).toBeDisabled();

	const save = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await save).postDataJSON() as { inserts: { shape_type: string; label: string }[] };
	expect(body.inserts.map((i) => [i.shape_type, i.label])).toEqual([['tag', 'letter']]);
});

test('the inspector offers each class its own attributes and transcription, and an attribute edit keeps the rest of the metadata', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const list = page.getByTestId('annotation-list');
	const detail = page.getByTestId('annotation-detail');

	// The caption transcribes, and its metadata holds no object: its attribute is refused rather than written over it.
	await list.getByRole('button', { name: /^caption/ }).click();
	await expect(detail.getByTestId('transcription-field')).toBeVisible();
	await detail.getByTestId('attr-legible').check();
	await expect(page.getByTestId('canvas-notice')).toHaveText(
		"This annotation's metadata is not an object, so legible cannot be set without losing it.",
	);
	await page.getByRole('button', { name: 'Back to list' }).click();

	await list.getByRole('button', { name: /^figure/ }).click();
	await expect(detail.getByTestId('transcription-field')).toHaveCount(0);
	await detail.getByTestId('attr-damaged').check();
	const save = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await save).postDataJSON() as { edits: { id: string; metadata?: string }[] };
	expect(body.edits).toEqual([
		{ id: 'fig-1', metadata: '{"damaged":"true","provenance":{"source":"ocr","page":3}}' },
	]);
});

test('the brush paints a mask saved as run lengths and drawn again after a reload, offers its size and output, and the image adjustments reset to neutral', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await expect(page.getByTestId('brush-controls')).toHaveCount(0);
	const painted = { x: 25, y: 115, width: 40, height: 20 };
	const before = await settledPixels(page, painted);
	await page.keyboard.press('u');
	await expect(page.getByTestId('brush-controls')).toContainText('20');
	// A stroke across the region from near the picture's left edge, committed with Enter, given the first class: the
	// brush's 20-pixel radius reaches past the edge, and the mask stops at it.
	const from = await onScreen(page, { x: 5, y: 125 });
	const to = await onScreen(page, { x: 65, y: 125 });
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 6 });
	await page.mouse.up();
	await page.keyboard.press('Enter');
	await page.getByTestId('class-picker').getByRole('option').first().click();
	const save = saved(page);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as {
		inserts: {
			shape_type: string;
			x: number;
			width: number;
			height: number;
			mask: string;
			mask_height: number;
			mask_width: number;
		}[];
	};
	const [ink] = body.inserts;
	expect([ink?.shape_type, ink?.x, ink?.mask_height, ink?.mask_width]).toEqual([
		'mask',
		0,
		ink?.height,
		ink?.width,
	]);
	// The mask is its run lengths over its box: COCO's compressed counts, every character `0` to `o`, which the canvas
	// decodes again after the reload and draws over the stroke.
	expect(ink?.mask).toMatch(/^[0-o]+$/);
	await page.reload();
	await ready(page);
	expect(Buffer.compare(await settledPixels(page, painted), before)).not.toBe(0);

	await page.keyboard.press('u');
	const output = page.getByTestId('brush-output');
	await expect(output).toHaveText(/mask/i);
	await output.click();
	await expect(output).toHaveText(/poly/i);

	await page.getByRole('button', { name: 'Image adjustments' }).click();
	const panel = page.getByTestId('image-adjust');
	await expect(panel.getByText('1.00')).toHaveCount(3);
	const reset = page.getByTestId('image-adjust-reset');
	await expect(reset).toBeDisabled();
	// The first slider is brightness; its thumb takes the arrow keys.
	await panel.getByRole('slider').first().focus();
	await page.keyboard.press('ArrowRight');
	await expect(reset).toBeEnabled();
	await reset.click();
	await expect(panel.getByText('1.00')).toHaveCount(3);
});

test('annotations that cannot be read leave the canvas read-only, and say why', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/api\/annotations\//,
		'the test fails the annotations read with a 503',
	);
	const who = await as(context, 'Annotator');
	await fault(page, who, `/api/annotations/${UNIT}`, 'fail');
	// The read is held: while it is under way the canvas is loading, and says nothing is unavailable.
	let release = (): void => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(`**/api/annotator/api/annotations/${UNIT}?*`, async (route) => {
		await held;
		await route.continue();
	});
	await page.goto('/projects/pages/tasks/pages-t1?project=pages');
	await expect(page.getByTestId('annotate-status')).toContainText('loading');
	await expect(page.getByTestId('canvas-readonly')).toHaveCount(0);
	release();
	await expect(page.getByTestId('annotate-status')).toContainText('load failed');
	await expect(page.getByTestId('canvas-readonly')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Rectangle', exact: true })).toHaveCount(0);
});

test('a task’s work in a label format this page does not read is refused on the canvas, naming both', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await fault(page, who, `/api/annotations/${UNIT}`, 'other-format');

	await page.goto('/projects/pages/tasks/pages-t1?project=pages');

	await expect(page.getByTestId('annotate-status')).toContainText(
		'load failed — the annotator answered a table that is label format 999, and this page reads label format 4: reload the page',
	);
	await expect(page.getByTestId('canvas-readonly')).toBeVisible();
});

test('a unit key its dataset cannot name is refused on the canvas in the door’s words', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		422,
		/\/api\/annotator\/api\/annotations\//,
		'the test opens a unit key its dataset cannot name',
	);
	await as(context, 'Annotator');
	await page.goto('/projects/pages/tasks/pages-bad?project=pages');

	await expect(page.getByTestId('canvas-refusal')).toContainText(
		"unit key 'letter-001/0/0' has 3 part(s), and this dataset names a unit by 2: doc_id/chunk_id",
	);
});

for (const { who, task, key, reason } of [
	{
		who: 'Viewer',
		task: 'pages-t1',
		key: NAME,
		reason: 'You view this project: the canvas is read-only.',
	},
	{
		who: 'Annotator',
		task: 'pages-held',
		key: 'A letter about the harvest · page 1',
		// By the name the holder last wrote under: the annotator keeps it from their own token.
		reason: 'This item is held by Sam Else: the canvas is read-only.',
	},
]) {
	test(`a reader who may not edit the item (${who} on ${task}) is offered View, and the canvas opens read-only`, async ({
		page,
		context,
	}) => {
		await as(context, who);
		await page.goto('/projects/pages');
		await page
			.getByRole('link', { name: `View ${key}`, exact: true })
			.and(page.locator(`[href="/projects/pages/tasks/${task}?project=pages"]`))
			.click();

		await expect(page.getByTestId('canvas-read-only')).toHaveText(reason);
		await expect(page.getByRole('button', { name: 'Rectangle', exact: true })).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
		await expect(
			page.getByTestId('classification-bar').getByRole('button', { name: 'letter' }),
		).toBeDisabled();
	});
}

test('a task that names several units opens its first, and says so', async ({ page, context }) => {
	await as(context, 'Annotator');
	await page.goto('/projects/pages/tasks/pages-multi?project=pages');

	await expect(page.getByTestId('canvas-one-unit')).toHaveText(
		`This item names 2 units. A task's draft holds one unit's shapes, so the canvas opens its first: ${NAME}.`,
	);
	await expect(page.getByRole('application', { name: CANVAS })).toBeVisible();
});

test('a URL naming another project than the task’s opens the task in its own', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/letters/tasks/pages-t1?project=letters');

	await expect(page).toHaveURL(/\/projects\/pages\/tasks\/pages-t1\?project=pages$/);
	await expect(page.getByTestId('annotate-status')).toContainText('2 annotations');
});

for (const item of [
	{
		name: 'a page, browsed',
		task: '/projects/pages/tasks/pages-t1?project=pages&pass=browse',
		recording: false,
		row: ['letter-001', '0'],
		t: null,
		position: /^Page 1 of 2$/,
	},
	{
		name: 'a recording’s segment past its start',
		task: '/projects/letters/tasks/letters-t2?project=letters',
		recording: true,
		row: ['letter-001', '1'],
		t: '3',
		position: /^Segment 2 of 2 · 0:0[3-6]$/,
	},
] as const) {
	test(`a task opens its item in Explore in one click, on the item in the player and centred on the atlas, and Explore returns to the task's pass in one: ${item.name}`, async ({
		page,
		context,
	}) => {
		await as(context, 'Annotator');
		if (item.recording) await asRecording(page, 'audio');
		await page.goto(item.task);
		await expect(page.getByTestId('task-panel')).toBeVisible();

		await page.getByRole('link', { name: 'Open in Explore' }).click();

		await expect(page).toHaveURL(/\/datasets\/lake~acme%24letters\?/);
		const params = new URL(page.url()).searchParams;
		expect(params.getAll('row')).toEqual(item.row);
		expect(params.get('t')).toBe(item.t);
		const player = page.getByRole('region', { name: 'Player' });
		await expect(player.getByTestId('viewer-title')).toHaveText('A letter from the harbour');
		await expect(player.getByTestId('viewer-position')).toHaveText(item.position);
		// The atlas beside it is centred on the item's point, which its ring marks.
		const atlas = page.getByRole('region', { name: 'Atlas' });
		const map = atlas.getByTestId('atlas-canvas');
		const ring = atlas.getByTestId('atlas-marker');
		await expect(map).toHaveAttribute('data-ready', 'true');
		await expect
			.poll(async () => {
				const [m, r] = await Promise.all([map.boundingBox(), ring.boundingBox()]);
				if (!m || !r) return Infinity;
				return Math.hypot(
					r.x + r.width / 2 - (m.x + m.width / 2),
					r.y + r.height / 2 - (m.y + m.height / 2),
				);
			})
			.toBeLessThan(1.5);

		await page.getByRole('link', { name: 'Back to the task' }).click();

		const back = item.task.replace(/[?.]/g, (c) => `\\${c}`);
		await expect(page).toHaveURL(new RegExp(`${back}$`));
		await expect(page.getByRole('link', { name: 'Open in Explore' })).toBeVisible();
	});
}

test('the way back to a task leaves the dataset page and its address once another row is opened there', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await page.getByRole('link', { name: 'Open in Explore' }).click();
	await expect(page.getByRole('link', { name: 'Back to the task' })).toBeVisible();

	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A letter about the harvest/ })
		.click();

	await expect(page.getByRole('link', { name: 'Back to the task' })).toHaveCount(0);
	await expect.poll(() => new URL(page.url()).searchParams.has('task')).toBe(false);
	expect(new URL(page.url()).searchParams.getAll('row')).not.toEqual(['letter-001', '0']);
});

test('a person who may label a task but whom the viewer refuses its dataset is offered no link to it', async ({
	consoleGuard,
	page,
	context,
}) => {
	const descriptor = '/api/datasets/lake~acme%24letters/descriptor';
	consoleGuard.allowRefusal(
		403,
		/\/api\/datasets\/lake~acme%24letters\/descriptor$/,
		'the test has the viewer refuse this person the dataset',
	);
	const who = await as(context, 'Annotator');
	await fault(page, who, descriptor, 'refused');

	await openItem(page);

	await expect
		.poll(async () =>
			(await callsOf(page, who)).some((call) => call.path === descriptor && call.status === 403),
		)
		.toBe(true);
	await expect(page.getByTestId('task-panel')).toBeVisible();
	await expect(page.getByRole('link', { name: 'Open in Explore' })).toHaveCount(0);
	await expect(page.getByTestId('task-dataset')).toHaveCount(0);
});

test('the picture is refitted and centred when the canvas’s box changes before the person moves the view', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	// The canvas's box changes after the picture was first fitted, as the filmstrip and the inspector settle.
	await page.setViewportSize({ width: 1100, height: 760 });
	const canvas = page.locator('canvas').first();
	// The picture's columns in the canvas's middle row: as many others on the left as on the right.
	await expect
		.poll(async () => {
			const png = await canvas.screenshot();
			return page.evaluate(
				async (bytes) => {
					const bitmap = await createImageBitmap(
						new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
					);
					const scratch = new OffscreenCanvas(bitmap.width, 1);
					const context2d = scratch.getContext('2d');
					if (!context2d) return Infinity;
					context2d.drawImage(bitmap, 0, -Math.floor(bitmap.height / 2));
					const { data } = context2d.getImageData(0, 0, bitmap.width, 1);
					// The picture is the document's warm hue; the page behind the canvas is neutral grey.
					const painted = (x: number) => (data[x * 4] ?? 0) - (data[x * 4 + 2] ?? 0) > 60;
					let left = 0;
					while (left < bitmap.width && !painted(left)) left += 1;
					let right = bitmap.width - 1;
					while (right > 0 && !painted(right)) right -= 1;
					return Math.abs(left - (bitmap.width - 1 - right));
				},
				[...png],
			);
		})
		.toBeLessThanOrEqual(2);
});

test('a picture the viewer could not sign is signed again by Try again', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/viewer\/api\/signed-media/,
		'the test fails the signing with a 503',
	);
	const who = await as(context, 'Annotator');
	await fault(page, who, '/api/signed-media', 'fail');
	await page.goto('/projects/pages/tasks/pages-t1?project=pages');
	await expect(page.getByText('The picture could not be signed.')).toBeVisible();
	await expect(page.getByText('The viewer signs the media')).toBeVisible();

	await fault(page, who, '/api/signed-media', 'clear');
	await page.getByRole('button', { name: /try again/i }).click();
	await expect(page.getByTestId('annotate-status')).toContainText('2 annotations');
});

test('the queue’s next claimed item is one step away, in the stream and the filmstrip', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const stream = page.getByRole('navigation', { name: 'Your labeling queue' });
	await expect(stream).toContainText('item 1 / 2');
	await expect(
		page.getByRole('navigation', { name: 'Your claimed items' }).getByRole('link'),
	).toHaveCount(2);
	// The step is a page transition, slowed here so the next item has loaded while it still runs: until it ends the
	// browser sends every press to the document root, so the canvas says it is busy and only then ready.
	await page.addStyleTag({
		content:
			'::view-transition-old(*), ::view-transition-new(*) { animation-duration: 3s !important; }',
	});
	await stream.getByRole('link', { name: 'Next item' }).click();
	await expect(page).toHaveURL(/\/projects\/pages\/tasks\/pages-t2\?project=pages$/);
	const region = page.getByRole('application', {
		name: 'Labeling canvas: A map of the harbour · page 1',
	});
	await expect(page.getByTestId('annotate-status')).toContainText(/\d+ annotations?/);
	await expect(region).toHaveAttribute('aria-busy', 'true');
	await expect(region).toHaveAttribute('data-ready', 'true');
	await expect(region).toHaveAttribute('aria-busy', 'false');
	await expect(stream).toContainText('item 2 / 2');
});

test('a drawn box opens the class picker at the shape: its keys class it, Escape discards it, and the panel names what keeps the item from being submitted', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	// The project's crumb is its title and a link back to it.
	await expect(
		page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Pages' }),
	).toHaveAttribute('href', /^\/projects\/pages(\?|$)/);
	await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(NAME);
	// The tab says the same names, not the ids the URL carries.
	await expect(page).toHaveTitle(`${NAME} · Pages · workbench`);
	const panel = page.getByTestId('task-panel');
	await expect(panel.getByTestId('task-panel-title')).toHaveText('Labeling');

	// Escape on a region just drawn: this task's classes are closed, so the box is not kept unclassed.
	await page.keyboard.press('b');
	const a = await onScreen(page, { x: 70, y: 60 });
	const b = await onScreen(page, { x: 100, y: 90 });
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y, { steps: 4 });
	await page.mouse.up();
	const picker = page.getByTestId('class-picker');
	await expect(picker.getByRole('option')).toHaveText([/figure\s+1/, /caption\s+2/]);
	await page.keyboard.press('Escape');
	await expect(picker).toBeHidden();
	await expect(page.getByTestId('canvas-notice')).toContainText(
		'every region on this task needs a class',
	);
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(2);

	// Drawn again, typed for: the class shows in the list with its colour, and one key changes it.
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y, { steps: 4 });
	await page.mouse.up();
	// Unclassed, it keeps the item from being submitted, and the panel says which region it is.
	await expect(panel.getByTestId('submit-check')).toContainText('1 region without a class: #');
	await expect(panel.getByTestId('task-submit')).toBeDisabled();
	await page.keyboard.type('cap');
	await page.keyboard.press('Enter');
	const list = page.getByTestId('annotation-list');
	await list.getByRole('button', { name: /^caption kept/ }).click();
	await page.keyboard.press('1');
	await expect(page.getByTestId('canvas-notice')).toHaveText('Labeled “figure”');

	await page.getByRole('button', { name: 'Save', exact: true }).click();
	// The shapes' own status is worded as theirs, under the item's state, which is still "Labeling".
	await expect(page.getByTestId('shape-status')).toHaveText(/^Shapes\s*2 kept\s*1 proposed$/);
	// A model's proposal nobody kept or removed keeps the item from being submitted, counted in the annotator's words.
	await expect(panel.getByTestId('submit-check-proposals')).toHaveText(
		'1 proposal on this item is neither kept nor removed: keep or remove it before submitting',
	);
	await expect(panel.getByTestId('task-submit')).toBeDisabled();
	await panel.getByTestId('remove-all-proposals').click();
	await expect(panel.getByTestId('submit-check-proposals')).toHaveCount(0);
	await panel.getByTestId('task-submit').click();
	await expect(panel.getByTestId('task-panel-title')).toHaveText('In review');
});

test('a reviewer opens someone’s submission, reads it as theirs to review, and sends it back with a note', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await page.goto('/projects/pages/tasks/pages-review?project=pages');
	const panel = page.getByTestId('task-panel');
	// The submitter by the name they last wrote under, their principal its tooltip nowhere lost.
	await expect(panel.getByTestId('task-panel-title')).toHaveText('Reviewing Sam Else’s work');
	await expect(panel.getByTestId('task-submit')).toHaveCount(0);

	const fired = page.waitForRequest((req) => req.url().includes('/tasks/pages-review/events'));
	await panel.getByTestId('task-request_changes').click();
	const dialog = page.getByTestId('send-back-dialog');
	await dialog.getByRole('textbox', { name: 'What should change' }).fill('Box the legend too.');
	// A note typed is not lost by Escape: the form asks, and keeping it goes back to writing.
	await page.keyboard.press('Escape');
	await dialog
		.getByTestId('send-back-discard')
		.getByRole('button', { name: 'Keep writing' })
		.click();
	await expect(dialog.getByRole('textbox', { name: 'What should change' })).toHaveValue(
		'Box the legend too.',
	);
	await dialog.getByRole('button', { name: 'Send back' }).click();
	expect((await fired).postDataJSON()).toEqual({
		event: 'request_changes',
		message: 'Box the legend too.',
	});
	await expect(panel.getByTestId('task-panel-title')).toHaveText('Changes requested');
	await expect(panel.getByTestId('review-note')).toContainText('Box the legend too.');
});

test('a reviewer walks the judge’s order: reads what it flagged, finds the flagged label, and says whether the flag was right only by unticking it', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	// The Review tab asks the judge about the items it had not read; the pass starts at the first flagged one.
	await page.goto('/projects/vetting?tab=review');
	await expect(page.getByTestId('review-judge')).toHaveText(
		'Judge stand-in-judge: 3 flagged, 1 clear.',
	);
	await page.getByTestId('review-start').click();
	await expect(page).toHaveURL(/\/tasks\/vetting-b\?/);
	await ready(page);
	const panel = page.getByTestId('task-panel');
	const judge = panel.getByTestId('task-judge');
	await expect(judge.getByTestId('judge-by')).toHaveText('judged by stand-in-judge stand-in.1');
	await expect(judge.getByTestId('judge-flag')).toHaveText(
		"The caption label: the stand-in judge doubts every 'caption': it would say 'figure' (suggests figure)",
	);
	// The flagged label is one click away.
	await judge.getByTestId('judge-flag-shape').click();
	await expect(page.getByTestId('annotation-detail')).toContainText('caption');

	// Sent back with the flag found right (the default): the decision says it, so nothing more is sent.
	let fired = page.waitForRequest((req) => req.url().includes('/tasks/vetting-b/events'));
	await panel.getByTestId('task-request_changes').click();
	const dialog = page.getByTestId('send-back-dialog');
	await expect(dialog.getByTestId('send-back-judge').getByRole('checkbox')).toBeChecked();
	await dialog.getByRole('textbox', { name: 'What should change' }).fill('Call it a figure.');
	await dialog.getByRole('button', { name: 'Send back' }).click();
	expect((await fired).postDataJSON()).toEqual({
		event: 'request_changes',
		message: 'Call it a figure.',
	});

	// The next flagged item: a flag on the whole item, sent back with the flag found wrong.
	await expect(page).toHaveURL(/\/tasks\/vetting-c\?/);
	await expect(panel.getByTestId('task-judge').getByTestId('judge-flag')).toHaveText(
		'Whole item: nothing is labelled on this item',
	);
	fired = page.waitForRequest((req) => req.url().includes('/tasks/vetting-c/events'));
	await panel.getByTestId('task-request_changes').click();
	await dialog.getByTestId('send-back-judge').getByRole('checkbox').click();
	await dialog.getByRole('textbox', { name: 'What should change' }).fill('Label the page.');
	await dialog.getByRole('button', { name: 'Send back' }).click();
	expect((await fired).postDataJSON()).toEqual({
		event: 'request_changes',
		message: 'Label the page.',
		judge_agreed: false,
	});

	// A plain accept of a flagged item sends nothing about the flag: the annotator records the disagreement.
	await expect(page).toHaveURL(/\/tasks\/vetting-d\?/);
	await expect(panel.getByTestId('task-judge').getByTestId('judge-flagged')).toBeVisible();
	fired = page.waitForRequest((req) => req.url().includes('/tasks/vetting-d/events'));
	await panel.getByTestId('task-accept').click();
	expect((await fired).postDataJSON()).toEqual({ event: 'accept' });
});

/** Where `word` (its `nth` occurrence) is drawn in `line`, as a page point at its middle. */
async function wordAt(
	line: Locator,
	word: string,
	nth = 0,
): Promise<{ x: number; y: number; left: number; right: number }> {
	const box = await line.evaluate(
		(el, [w, n]) => {
			// The line's own text: its stretches, without the class tags drawn between them.
			const text = [...el.querySelectorAll('[data-offset]')].map((x) => x.textContent).join('');
			let at = -1;
			for (let i = 0; i <= Number(n); i += 1) at = text.indexOf(String(w), at + 1);
			if (at < 0) return null;
			// Walk the line's stretches (`data-offset`) for the text node holding the word.
			for (const stretch of el.querySelectorAll<HTMLElement>('[data-offset]')) {
				const start = Number(stretch.dataset.offset);
				const node = stretch.firstChild;
				const length = node?.textContent?.length ?? 0;
				const local = at - start;
				if (node && local >= 0 && local < length) {
					const range = document.createRange();
					range.setStart(node, local);
					range.setEnd(node, Math.min(length, local + String(w).length));
					const r = range.getBoundingClientRect();
					return { x: r.x, y: r.y, width: r.width, height: r.height };
				}
			}
			return null;
		},
		[word, nth] as const,
	);
	if (!box) throw new Error(`“${word}” is not drawn in the line`);
	return {
		x: box.x + box.width / 2,
		y: box.y + box.height / 2,
		left: box.x,
		right: box.x + box.width,
	};
}

test('a text item is labelled by selecting its words: the picker classes a span, overlapping spans sit on lanes, an edge moves and comes back, a correction re-anchors them and is saved and read back in code points, and a class key relabels the chosen span', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const violations = await watchCsp(page);
	await page.goto('/projects/notes/tasks/notes-t1?project=notes');
	await expect(page.getByTestId('text-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(page).toHaveTitle(`${NAME} · Entities · workbench`);
	const line = page.getByTestId('text-document-line-0');
	await expect(line).toHaveText('The ships came into the harbour at dawn.');
	const picker = page.getByTestId('class-picker');
	const notice = page.getByTestId('canvas-notice');
	// The side panel speaks of spans on a text.
	await expect(page.getByTestId('submit-check')).toContainText(
		"Nothing is marked yet: mark the item's spans first.",
	);

	// A word double-clicked is a span with its picker open; Escape on a task whose classes are closed discards it.
	let at = await wordAt(line, 'harbour');
	await page.mouse.dblclick(at.x, at.y);
	await expect(picker.getByRole('option')).toHaveText([/person\s+1/, /place\s+2/]);
	await page.keyboard.press('Escape');
	await expect(notice).toContainText('every span on this task needs a class');
	await expect(page.getByTestId('span-tag')).toHaveCount(0);

	// Its digit classes it.
	at = await wordAt(line, 'ships');
	await page.mouse.dblclick(at.x, at.y);
	await page.keyboard.press('1');
	await expect(notice).toHaveText('Labeled “person”');
	// A stretch dragged across it is a second span over the same word, on a lane of its own.
	const from = await wordAt(line, 'ships');
	const to = await wordAt(line, 'came');
	await page.mouse.move(from.left + 1, from.y);
	await page.mouse.down();
	await page.mouse.move(to.right - 1, to.y, { steps: 6 });
	await page.mouse.up();
	await picker.getByRole('option', { name: /place/ }).click();
	await expect(page.getByTestId('span-tag')).toHaveText(['person', 'place']);
	const stretch = (text: string) =>
		line.getByTestId('span-stretch').filter({ hasText: new RegExp(`^${text}$`) });
	await expect(line.getByTestId('span-stretch')).toHaveText(['ships', 'came']);
	await expect(stretch('ships')).toHaveAttribute('title', 'person · place');

	// The selected span's start moves a character with Alt+Shift+→, and an undo puts it back.
	await page.keyboard.press('Alt+Shift+ArrowRight');
	await expect(stretch('hips')).toHaveAttribute('title', 'person · place');
	await expect(stretch('s')).toHaveAttribute('title', 'person');
	await page.keyboard.press('Control+z');
	await expect(stretch('ships')).toHaveAttribute('title', 'person · place');

	const saved = () =>
		page.waitForRequest(
			(req) => req.method() === 'POST' && req.url().includes(`/api/annotations/${UNIT}?`),
		);
	type Save = {
		inserts: {
			id: string;
			shape_type: string;
			text: string;
			source: string;
			label: string;
			parent_id: string;
			char_start: number;
			char_end: number;
		}[];
		edits: { id: string; text?: string }[];
		spans: { id: string; char_start: number; char_end: number }[];
	};
	let save = saved();
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const first = (await save).postDataJSON() as Save;
	const doc = first.inserts.find((i) => i.parent_id === '');
	expect(doc).toMatchObject({
		shape_type: 'text',
		source: 'dataset',
		text: 'The ships came into the harbour at dawn.',
	});
	expect(
		first.inserts
			.filter((i) => i.parent_id !== '')
			.map((i) => [i.label, i.parent_id === doc?.id, i.char_start, i.char_end]),
	).toEqual([
		['person', true, 4, 9],
		['place', true, 4, 14],
	]);

	// A correction moves the words, Enter applies it, and each span follows the words it marked. The new opening is a
	// character outside the BMP: one code point, two UTF-16 units, and a span's offsets are code points.
	const correct = page.getByRole('button', { name: 'Correct the text of line 1' });
	const editor = page.getByRole('textbox', { name: 'Correct line 1' });
	await correct.click();
	await editor.fill('𝔄t dawn the ships came into the harbour.');
	await editor.press('Enter');
	await expect(line).toHaveText(/^𝔄t dawn the ships/);
	await expect(stretch('ships')).toHaveAttribute('title', 'person · place');
	// Ctrl+S with a correction open applies it before it saves.
	await correct.click();
	await editor.fill('𝔄t dawn the ships came into the harbour. Then they left.');
	save = saved();
	await editor.press('Control+s');
	const second = (await save).postDataJSON() as Save;
	expect(second.edits.map((e) => e.text)).toEqual([
		'𝔄t dawn the ships came into the harbour. Then they left.',
	]);
	expect(second.spans.map((e) => [e.char_start, e.char_end])).toEqual([
		[12, 17],
		[12, 22],
	]);

	// Read back: the corrected text and its spans where their words are.
	await page.reload();
	await expect(page.getByTestId('text-canvas')).toHaveAttribute('data-ready', 'true');
	await expect
		.poll(() =>
			line.evaluate((el) =>
				[...el.querySelectorAll('[data-offset]')].map((x) => x.textContent).join(''),
			),
		)
		.toBe('𝔄t dawn the ships came into the harbour. Then they left.');
	await expect(stretch('ships')).toHaveAttribute('title', 'person · place');

	// Text selected and let go of with Escape is not what the next class key labels, nor is it once an annotation is
	// chosen in the list: the key relabels that annotation.
	await line.evaluate((el) => {
		const stretch = [...el.querySelectorAll('[data-offset]')].find((s) =>
			s.textContent?.includes('harbour'),
		);
		const node = stretch?.firstChild;
		const text = node?.textContent ?? '';
		if (!node) return;
		const range = document.createRange();
		range.setStart(node, text.indexOf('harbour'));
		range.setEnd(node, text.indexOf('harbour') + 'harbour'.length);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
	});
	await page.keyboard.press('Escape');
	expect(await page.evaluate(() => String(window.getSelection()))).toBe('');
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^person/ })
		.click();
	await page.keyboard.press('2');
	await expect(notice).toHaveText('Labeled “place”');
	await expect(page.getByTestId('span-tag')).toHaveText(['place', 'place']);
	await expect(page.getByTestId('task-panel').getByTestId('task-submit')).toBeEnabled();
	expect(await violations()).toEqual([]);
});

test('a reviewer compares a consensus item with its other replica’s draft on the picture, takes its shapes into the item, and an undo gives one back', async ({
	page,
	context,
	browser,
}) => {
	await as(context, 'Reviewer');
	await page.goto('/projects/pages/tasks/pagesg-r1?project=pages');
	await ready(page);
	const extra = { x: 96, y: 6, width: 48, height: 38 };
	const before = await settledPixels(page, extra);

	// The other replica's work is read from its own task's draft, never from rows two replicas could share.
	const draft = page.waitForRequest(
		(req) =>
			req.method() === 'GET' && new URL(req.url()).pathname.endsWith('/tasks/pagesg-r2/draft'),
	);
	await page.getByTestId('compare-version').selectOption('pagesg-r2');
	await draft;
	const summary = page.getByTestId('compare-summary');
	await expect(summary).toHaveText('6 differences · 2 alike');
	const differences = page.getByTestId('compare-differences').getByRole('listitem');
	// Each kind is paired by what it is. The seal, a polygon, pairs with the other replica's seal a pixel aside and
	// never with the stamp filling the other half of its box. The two inks, masks over one box, share no pixel and
	// stand apart. The mark, a keypoint, is the other's mark a pixel aside, moved.
	await expect(differences).toHaveText([
		/differs: caption → figure/,
		/only yours: ink · mask/,
		/differs: mark · keypoint/,
		/only theirs: figure · bbox/,
		/only theirs: stamp · polygon/,
		/only theirs: ink · mask/,
	]);
	// The other replica's box only it has is drawn on the picture, where the item has none.
	expect(Buffer.compare(await settledPixels(page, extra), before)).not.toBe(0);

	await differences
		.filter({ hasText: 'only theirs: figure' })
		.getByRole('button', { name: 'Take' })
		.click();
	await expect(summary).toHaveText('5 differences · 3 alike');
	await differences
		.filter({ hasText: 'differs: caption' })
		.getByRole('button', { name: 'Take' })
		.click();
	await expect(summary).toHaveText('4 differences · 4 alike');
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(6);
	await page.keyboard.press('Control+z');
	await expect(summary).toHaveText('5 differences · 3 alike');

	const save = page.waitForRequest(
		(req) => req.method() === 'POST' && req.url().includes('/api/annotations/letter-002/0?'),
	);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const request = await save;
	expect(new URL(request.url()).searchParams.get('task')).toBe('pagesg-r1');
	const body = request.postDataJSON() as {
		inserts: { label: string; x: number; y: number; status: string }[];
		deletes: string[];
	};
	expect(body.inserts.map((i) => [i.label, i.x, i.y, i.status])).toEqual([
		['figure', 100, 10, 'accepted'],
	]);
	expect(body.deletes).toEqual([]);

	// The holder of a replica of another consensus item, who may not review it, is offered no other replica to compare
	// (nor could read one: the annotator's door refuses it).
	const other = await browser.newContext();
	await as(other, 'Annotator');
	const holder = await other.newPage();
	await holder.goto(`${EDGE}/projects/pairs/tasks/pairs-g1-r1?project=pairs`);
	await ready(holder);
	await expect(holder.getByTestId('task-panel')).toBeVisible();
	await expect(holder.getByTestId('compare-panel')).toHaveCount(0);
	await other.close();
});

/** Every assist call the page sends, as the browser sent it. */
function assistAsks(page: Page): Request[] {
	const asked: Request[] = [];
	page.on('request', (req) => {
		if (
			new URL(req.url()).pathname.startsWith('/api/annotator/api/assist/') &&
			req.method() === 'POST'
		)
			asked.push(req);
	});
	return asked;
}

/** Open the Assist panel, reading the endpoint's models. */
async function openAssist(page: Page): Promise<Locator> {
	await page.getByTestId('assist-open').click();
	return page.getByTestId('assist-panel');
}

const modelRow = (panel: Locator, name: string): Locator =>
	panel.locator(`[data-testid="assist-model"][data-model="${name}"]`);

test('a model asked from the canvas proposes shapes, each naming its model, version and score, and Keep all and Remove all are one action and one undo each', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const asked = assistAsks(page);
	const panel = await openAssist(page);
	// The endpoint's models by title, and what each is: its name and version. Which prompts each takes is the endpoint's
	// word: the detector is asked with words, the segmenter armed for a box or clicks.
	await expect(panel.getByTestId('assist-model')).toHaveCount(5);
	// A model that proposes nothing judges labels only, and is no model to ask.
	await expect(modelRow(panel, 'stand-in-judge')).toHaveCount(0);
	await expect(modelRow(panel, 'stand-in-detector')).toContainText('Stand-in detector');
	await expect(modelRow(panel, 'stand-in-detector').getByTestId('assist-model-version')).toHaveText(
		'stand-in-detector · stand-in.1 · returns bbox',
	);
	await expect(modelRow(panel, 'stand-in-segmenter').getByRole('button')).toHaveText([
		'Box or click',
	]);
	await panel.getByTestId('assist-prompt').fill('stamp');
	await modelRow(panel, 'stand-in-detector').getByRole('button', { name: 'Find' }).click();

	await expect(page.getByTestId('canvas-notice')).toContainText(
		'1 proposal from stand-in-detector stand-in.1',
	);
	expect(asked[0]?.postDataJSON()).toEqual({
		model: 'stand-in-detector',
		prompt: 'stamp',
		region: null,
		points: [],
		task_id: 'pages-t1',
	});
	expect(new URL(asked[0]?.url() ?? '').pathname).toBe(`/api/annotator/api/assist/${UNIT}`);
	// Each proposal says what made it: the seeded one and the detector's, beside the person's figure, which says nothing.
	const list = page.getByTestId('annotation-list');
	await expect(list.getByTestId('annotation-made-by')).toHaveText([
		'seed-detector · seed.1 · 0.82',
		'stand-in-detector · stand-in.1 · 0.70',
	]);
	await list.getByRole('button', { name: /stand-in-detector/ }).click();
	const detail = page.getByTestId('annotation-detail');
	await expect(detail.getByTestId('annotation-model-version')).toHaveText('stand-in.1');
	await expect(detail.getByTestId('annotation-score')).toHaveText('0.70');
	// A person's figure is never offered as a proposal.
	await page.keyboard.press('Escape');
	await list.getByRole('button', { name: /^figure kept/ }).click();
	await expect(detail.getByTestId('reset-to-proposal')).toHaveCount(0);
	await page.keyboard.press('Escape');

	// The segmenter is armed: each click is a point of its session, the − sign marks the next "not this", and each
	// answer replaces the last, so one proposal stands.
	await openAssist(page);
	await modelRow(panel, 'stand-in-segmenter').getByTestId('assist-arm').click();
	await expect(page.getByTestId('assist-armed')).toContainText('Stand-in segmenter');
	// The panel is put away before the picture takes the clicks.
	await expect(panel).toBeHidden();
	// Clicks off the item's shapes, which a press would otherwise select.
	await clickImage(page, { x: 75, y: 70 });
	await expect.poll(() => asked.length).toBe(2);
	await page.getByTestId('assist-sign').click();
	await clickImage(page, { x: 140, y: 60 });
	await expect.poll(() => asked.length).toBe(3);
	const third = asked[2];
	if (!third) throw new Error('the third assist request was not sent');
	const points = (third.postDataJSON() as { points: { positive: boolean }[] }).points;
	expect(points.map((p) => p.positive)).toEqual([true, false]);
	await expect(page.getByTestId('assist-armed')).toContainText('2 points');
	await expect(list.getByTestId('annotation-made-by')).toHaveText([
		'seed-detector · seed.1 · 0.82',
		'stand-in-detector · stand-in.1 · 0.70',
		'stand-in-segmenter · stand-in.1 · 0.85',
	]);
	await page.getByTestId('assist-done').click();
	await page.getByTestId('assist-disarm').click();

	// Keep all is one action: Alt+A keeps the three, each still naming its model, and one undo gives all three back.
	const shapes = page.getByTestId('shape-status');
	await expect(shapes).toHaveText(/1 kept\s*3 proposed/);
	const panelHead = page.getByTestId('task-panel');
	await expect(panelHead.getByTestId('keep-all-proposals')).toHaveText(/Keep all \(3\)/);
	await page.keyboard.press('Alt+a');
	await expect(shapes).toHaveText(/^Shapes\s*4 kept$/);
	await expect(list.getByTestId('annotation-made-by')).toHaveCount(3);
	await expect(panelHead.getByTestId('keep-all-proposals')).toHaveCount(0);
	await page.keyboard.press('Control+z');
	await expect(shapes).toHaveText(/1 kept\s*3 proposed/);
	// Remove all is one action too, and one undo.
	const count = page.getByTestId('shape-count');
	await panelHead.getByTestId('remove-all-proposals').click();
	await expect(count).toHaveText('1');
	await page.keyboard.press('Control+z');
	await expect(count).toHaveText('4');
	await expect(shapes).toHaveText(/1 kept\s*3 proposed/);

	// The proposals the canvas made are saved as proposals that say what made them.
	const save = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await save).postDataJSON() as {
		inserts: {
			id: string;
			status: string;
			source: string;
			model_version: string;
			confidence: number;
		}[];
	};
	expect(body.inserts.map((i) => [i.status, i.source, i.model_version, i.confidence])).toEqual([
		['prediction', 'model:stand-in-detector', 'stand-in.1', 0.7],
		['prediction', 'model:stand-in-segmenter', 'stand-in.1', expect.closeTo(0.85, 5)],
	]);
	// Each under the id the annotator issued it with, which is what makes it the model's row and not a claim to be one.
	const issued = new Set<string>();
	for (const ask of asked) {
		const answer = (await (await ask.response())?.json()) as
			| { proposals?: { id: string }[] }
			| undefined;
		for (const p of answer?.proposals ?? []) issued.add(p.id);
	}
	expect(body.inserts.every((i) => issued.has(i.id))).toBe(true);
	await expect(page.getByTestId('canvas-notice')).toHaveText('Annotations saved');

	// R turns a proposal down: it is no label, and both the list and its detail say it is not published.
	await list.getByRole('button', { name: /stand-in-segmenter/ }).click();
	await page.keyboard.press('r');
	await page.getByRole('button', { name: 'Back to list' }).click();
	const rejected = list.getByRole('button', { name: /stand-in-segmenter/ });
	await expect(rejected.getByTestId('not-published')).toHaveText('rejected · not published');
	await expect(page.getByTestId('canvas-notice')).toHaveText('Rejected: it is not published');
	await rejected.click();
	await expect(detail.getByTestId('not-published')).toHaveText('not published');
	await page.getByRole('button', { name: 'Back to list' }).click();

	// A model that takes no prompt is offered as it is, and asked with none: its tag is a proposal like any other.
	await openAssist(page);
	await modelRow(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('canvas-notice')).toContainText(
		'1 proposal from stand-in-tagger stand-in.1',
	);
	expect(asked.at(-1)?.postDataJSON()).toEqual({
		model: 'stand-in-tagger',
		prompt: null,
		region: null,
		points: [],
		task_id: 'pages-t1',
	});
	await expect(
		list.getByTestId('annotation-made-by').filter({ hasText: 'stand-in-tagger' }),
	).toHaveText('stand-in-tagger · stand-in.1 · 0.60');
	await expect(panelHead.getByTestId('keep-all-proposals')).toHaveText(/Keep all \(3\)/);
	await page.keyboard.press('Alt+r');
	await expect(panelHead.getByTestId('keep-all-proposals')).toHaveCount(0);
	await expect(
		list.getByTestId('annotation-made-by').filter({ hasText: 'stand-in-tagger' }),
	).toHaveCount(0);
});

test('an endpoint that does not answer in time, one that fails, and a deployment with none are each said, never as an empty answer', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(502, /\/api\/annotator\/api\/assist\//, 'the test’s endpoint fails');
	consoleGuard.allowRefusal(
		504,
		/\/api\/annotator\/api\/assist\//,
		'the test’s endpoint does not answer in time',
	);
	const who = await as(context, 'Annotator');
	await openItem(page);
	const list = page.getByTestId('annotation-list');
	await expect(list.getByRole('button')).toHaveCount(2);
	let panel = await openAssist(page);
	await panel.getByTestId('assist-prompt').fill('stamp');
	await modelRow(panel, 'stand-in-slow').getByRole('button', { name: 'Find' }).click();
	const error = page.getByTestId('assist-error');
	await expect(error).toHaveText('Assist failed: the model endpoint did not answer within 30 s');
	await expect(page.getByTestId('canvas-notice')).toHaveText(
		'Assist failed: the model endpoint did not answer within 30 s',
	);
	await expect(list.getByRole('button')).toHaveCount(2);

	panel = await openAssist(page);
	await modelRow(panel, 'stand-in-failing').getByRole('button', { name: 'Find' }).click();
	await expect(error).toHaveText(
		'Assist failed: the model endpoint failed (500): stand-in-failing fails every ask',
	);
	await expect(page.getByTestId('canvas-notice')).not.toContainText('proposal');
	await expect(list.getByRole('button')).toHaveCount(2);

	// A deployment that names no model endpoint offers no model, and says why.
	await fault(page, who, '/api/assist/models', 'no-endpoint');
	await openItem(page);
	panel = await openAssist(page);
	await expect(panel.getByTestId('assist-unavailable')).toHaveText(
		'Assist is unavailable: this deployment names no model endpoint.',
	);
	await expect(panel.getByTestId('assist-model')).toHaveCount(0);
});

test('a reviewer judges three items in one pass by key: accepts one, fixes and accepts one only once its proposal is settled, sends one back', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await page.goto('/projects/judging?tab=review');
	await page.getByTestId('review-start').click();
	const panel = page.getByTestId('task-panel');
	const walk = page.getByRole('navigation', { name: 'Reviewing' });
	await ready(page);
	await expect(panel.getByTestId('task-panel-title')).toHaveText('Reviewing Alma Alpha’s work');
	// The page's heading says what the reader is doing, as the panel does.
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(
		'Reviewing A letter from the harbour · page 1',
	);
	await expect(walk).toContainText('item 1 / 3');

	const accepted = page.waitForRequest((req) => req.url().includes('/tasks/judging-a/events'));
	await page.keyboard.press('Shift+A');
	expect((await accepted).postDataJSON()).toEqual({ event: 'accept' });
	// Where the reviewer is in the pass they started, out of what waited then: not the shrinking remainder.
	await expect(page).toHaveURL(/\/tasks\/judging-b\?of=3&done=1&pass=review/);
	await ready(page);
	await expect(panel.getByTestId('task-panel-title')).toHaveText('Reviewing Bert Beta’s work');
	await expect(walk).toContainText('item 2 / 3');
	// The verdict is said on the item the pass moved to.
	await expect(page.getByTestId('canvas-notice')).toHaveText(
		'Accepted: A letter from the harbour · page 1.',
	);

	// This item holds a proposal nobody kept or removed: it is counted, and neither verdict that accepts it is offered.
	const judged = calls(page, '/tasks/judging-b/events');
	const held =
		'1 proposal on this item is neither kept nor removed: keep or remove it before accepting';
	await expect(panel.getByTestId('review-check-proposals')).toHaveText(held);
	await expect(panel.getByTestId('task-accept')).toBeDisabled();
	await expect(panel.getByTestId('task-fix_and_accept')).toBeDisabled();
	await page.keyboard.press('Shift+A');
	await expect(panel.getByTestId('task-failure')).toHaveText(held);
	expect(judged).toEqual([]);
	// Removed, it is the reviewer's fix: saved with the verdict that carries it.
	const saves = annotationCalls(page);
	await page.keyboard.press('Alt+r');
	await expect(panel.getByTestId('review-check-proposals')).toHaveCount(0);
	const fixed = page.waitForRequest((req) => req.url().includes('/tasks/judging-b/events'));
	await page.keyboard.press('Shift+F');
	expect((await fixed).postDataJSON()).toEqual({ event: 'fix_and_accept' });
	expect(
		saves
			.filter((req) => req.method() === 'POST' && req.url().includes('task=judging-b'))
			.map((req) => (req.postDataJSON() as { deletes: string[] }).deletes),
	).toEqual([['cap-1']]);
	await expect(page).toHaveURL(/\/tasks\/judging-c\?of=3&done=2&pass=review/);
	await ready(page);
	await expect(panel.getByTestId('task-panel-title')).toHaveText('Reviewing Sam Else’s work');
	await expect(walk).toContainText('item 3 / 3');

	// The button and the form it opens name one action.
	await expect(panel.getByTestId('task-request_changes')).toHaveText('Send back…');
	await page.keyboard.press('Shift+R');
	const dialog = page.getByTestId('send-back-dialog');
	await expect(dialog.getByRole('heading')).toHaveText(/^Send back \S/);
	await dialog.getByRole('textbox', { name: 'What should change' }).fill('Box the seal too.');
	const sentBack = page.waitForRequest((req) => req.url().includes('/tasks/judging-c/events'));
	await dialog.getByRole('button', { name: 'Send back' }).click();
	expect((await sentBack).postDataJSON()).toEqual({
		event: 'request_changes',
		message: 'Box the seal too.',
	});

	// Past the last item the pass ends where it started, with nothing left to review.
	await expect(page).toHaveURL(/\/projects\/judging\?tab=review/);
	await expect(page.getByTestId('review-waiting')).toHaveText(
		'Nothing is waiting for your review.',
	);
	// The last verdict is said there, once: a reload does not say it again.
	await expect(page.getByTestId('review-told')).toHaveText(/^Sent back: \S.*\.$/);
	await page.reload();
	await expect(page.getByTestId('review-waiting')).toHaveText(
		'Nothing is waiting for your review.',
	);
	await expect(page.getByTestId('review-told')).toHaveCount(0);
});

test('a verdict on an item reached by skipping ahead goes on to the first item still waiting, its place and the strip’s agreeing', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await page.goto('/projects/judging?tab=review');
	await page.getByTestId('review-start').click();
	const walk = page.getByRole('navigation', { name: 'Reviewing' });
	await ready(page);
	await expect(walk).toContainText('item 1 / 3');
	await page.getByTestId('task-stream-next').click();
	await expect(page).toHaveURL(/\/tasks\/judging-b\?/);
	await ready(page);
	await expect(walk).toContainText('item 2 / 3');

	await page.keyboard.press('Shift+R');
	const dialog = page.getByTestId('send-back-dialog');
	await dialog.getByRole('textbox', { name: 'What should change' }).fill('Box the seal too.');
	await dialog.getByRole('button', { name: 'Send back' }).click();

	// The item skipped is still waiting: the pass goes back to it, second of three, with one more after it.
	await expect(page).toHaveURL(/\/tasks\/judging-a\?of=3&done=1&pass=review/);
	await ready(page);
	await expect(walk).toContainText('item 2 / 3');
	await expect(page.getByTestId('task-stream-next')).toBeVisible();
	await expect(page.getByTestId('filmstrip-item')).toHaveCount(2);
	await expect(page.getByTestId('filmstrip-item').first()).toHaveAttribute(
		'aria-label',
		'Item 2 of 3',
	);
	await expect(page.getByTestId('filmstrip-item').last()).toHaveAttribute(
		'aria-label',
		'Item 3 of 3',
	);
	await expect(page.getByTestId('canvas-notice')).toHaveText(
		'Sent back: A letter about the harvest · page 1.',
	);
});

test('a verdict whose read of the walk fails goes on to the decided item’s neighbour, never to a pass that reads as done', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/projects\/[^/]+\/tasks/,
		'the test fails the walk’s read with a 503',
	);
	await as(context, 'Reviewer');
	await page.goto('/projects/judging?tab=review');
	await page.getByTestId('review-start').click();
	await ready(page);
	await expect(page).toHaveURL(/\/tasks\/judging-a\?/);
	// The read of the first item still waiting fails, and answers only once the walk has been read again without the
	// decided item.
	const walkReadAgain = page.waitForResponse(
		(res) =>
			res.request().method() === 'GET' &&
			/\/projects\/judging\/tasks\?.*around=judging-a/.test(res.url()),
	);
	await page.route(
		/\/api\/annotator\/projects\/judging\/tasks\?.*limit=1&offset=0/,
		async (route) => {
			await walkReadAgain;
			await route.fulfill({ status: 503, json: { detail: 'the annotator is busy' } });
		},
	);

	await page.keyboard.press('Shift+A');

	await expect(page).toHaveURL(/\/tasks\/judging-b\?of=3&done=1&pass=review/);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('back on the review list after a verdict, the judge is asked only about the items still waiting', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(502, /\/api\/annotator\/api\/judge\//, 'the test makes the judge fail');
	await as(context, 'Reviewer');
	// The project's judge fails every ask, so the four items stay unread for the next round to ask about.
	await page.goto('/projects/appeals?tab=review');
	await expect(page.getByTestId('review-judge')).toHaveText(
		'The judge is unavailable: the model endpoint failed (500): stand-in-failing fails every ask',
	);
	await page.getByTestId('review-start').click();
	await ready(page);
	const decided = new URL(page.url()).pathname.split('/').at(-1) ?? '';
	await page.keyboard.press('Shift+R');
	const dialog = page.getByTestId('send-back-dialog');
	await dialog.getByRole('textbox', { name: 'What should change' }).fill('Box the seal too.');
	await dialog.getByRole('button', { name: 'Send back' }).click();
	await expect(page).not.toHaveURL(new RegExp(`/tasks/${decided}\\?`));
	await ready(page);

	const asked: string[] = [];
	page.on('request', (req) => {
		const url = new URL(req.url());
		if (url.pathname.startsWith('/api/annotator/api/judge/'))
			asked.push(url.searchParams.get('task') ?? '');
	});
	await page.getByRole('link', { name: "Back to the project's queue" }).click();
	await expect(page.getByTestId('project-screen')).toHaveText('Items');
	await openScreen(page, 'Review');

	await expect(page.getByTestId('review-judge')).toHaveText(
		'The judge is unavailable: the model endpoint failed (500): stand-in-failing fails every ask',
	);
	await expect(page.getByTestId('review-list').locator(':scope > li')).toHaveCount(3);
	expect(asked).toHaveLength(3);
	expect(asked).not.toContain(decided);
});

test('a person browses a project’s labeled work read-only, one item after another, its filter in the address', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	// The labeled work: an item claimed and never drawn on is not among it.
	await page.goto('/projects/judging?tab=browse');
	await expect(page.getByTestId('browse-list').getByRole('link')).toHaveCount(4);
	await page.goto('/projects/judging?tab=browse&label=figure');
	await expect(page.getByTestId('browse-list').getByRole('link')).toHaveCount(4);
	await page.getByTestId('browse-start').click();

	await ready(page);
	await expect(page).toHaveURL(/\/tasks\/judging-a\?label=figure&pass=browse/);
	const walk = page.getByRole('navigation', { name: 'Browsing' });
	await expect(walk).toContainText('item 1 / 4');
	await expect(page.getByTestId('canvas-read-only')).toHaveText(
		'Browsing: the canvas is read-only.',
	);
	await expect(page.getByRole('button', { name: 'Rectangle', exact: true })).toHaveCount(0);
	await expect(page.getByTestId('task-panel').getByRole('button')).toHaveCount(0);
	// The panel says where the item stands, in browse words, never a labeler's or a reviewer's.
	await expect(page.getByTestId('task-panel-title')).toHaveText('Browsing');
	await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^Browsing \S/);
	await expect(page.getByTestId('task-panel')).toContainText(
		'Submitted by Alma Alpha, waiting for a reviewer. You see the item as it was last saved',
	);

	await page.keyboard.press('PageDown');
	await expect(page).toHaveURL(/\/tasks\/judging-b\?label=figure&pass=browse/);
	await expect(walk).toContainText('item 2 / 4');
	await page.reload();
	await expect(page.getByRole('navigation', { name: 'Browsing' })).toContainText('item 2 / 4');
});

const PHASES = ['wait', 'prepare', 'upload', 'encode', 'gpu', 'done'];

/** One canvas's reading once its frames have been reported done by the GPU, which comes after their submission. */
async function reported(page: Page, name: string) {
	await expect
		.poll(async () => (await canvasReading(page, name)).phases?.done.ms?.count ?? 0)
		.toBeGreaterThan(0);
	return canvasReading(page, name);
}

test('with perf=1 each of the five canvases reports the same six phases, and the page lists the work done off the frame and the intervals between animation frames', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const readout = (name: string) =>
		page.locator(`[data-testid="perf-readout"][data-canvas="${name}"]`);
	const drawing = async (name: string): Promise<void> => {
		await expect
			.poll(async () => Number(await readout(name).getAttribute('data-frames')))
			.toBeGreaterThan(0);
	};
	const seen: Record<string, Awaited<ReturnType<typeof canvasReading>>> = {};

	await page.goto('/datasets/lake~acme%24letters?max=atlas&perf=1');
	await drawing('atlas');
	seen['atlas'] = await reported(page, 'atlas');
	await page.goto('/datasets/lake~acme%24letters?max=graph');
	await drawing('graph');
	seen['graph'] = await reported(page, 'graph');
	// The player's page picture: a wheel over it is a frame someone asked for.
	await page.goto('/datasets/lake~acme%24letters?row=letter-001&row=0');
	await drawing('image stage');
	const stage = await page.getByTestId('image-stage').first().boundingBox();
	if (!stage) throw new Error('the image stage has no box');
	await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);
	const before = Number(await readout('image stage').getAttribute('data-frames'));
	await page.mouse.wheel(0, -120);
	await expect
		.poll(async () => Number(await readout('image stage').getAttribute('data-frames')))
		.toBeGreaterThan(before);
	seen['image stage'] = await reported(page, 'image stage');
	await page.goto('/projects/films/tasks/films-t1?project=films');
	await expect(page.getByTestId('temporal-canvas')).toHaveAttribute('data-ready', 'true');
	await drawing('time strip');
	seen['time strip'] = await reported(page, 'time strip');
	await openItem(page);
	await drawing('labeling canvas');
	seen['labeling canvas'] = await reported(page, 'labeling canvas');

	for (const [name, reading] of Object.entries(seen)) {
		expect(Object.keys(reading.phases), name).toEqual(PHASES);
		for (const phase of PHASES)
			expect(reading.phases[phase as 'wait'].about, `${name}: ${phase}`).not.toBe('');
		for (const phase of ['wait', 'prepare', 'upload', 'encode', 'done'] as const)
			expect(reading.phases[phase].ms?.count, `${name}: ${phase}`).toBeGreaterThan(0);
		expect(reading.phases.upload.totalBytes, name).toBeGreaterThan(0);
		expect(reading.cpuMs?.count, name).toBeGreaterThan(0);
	}

	const readings = await copyReadings(page);
	// The picture and the pages before it were decoded off the frame; no worker runs, and no atlas picture was fetched.
	expect(readings.offFrame.imageDecodes.count).toBeGreaterThan(0);
	expect(readings.offFrame.imageDecodes.ms?.count).toBeGreaterThan(0);
	expect(readings.offFrame.workerJobs).toEqual({ count: 0, ms: null });
	expect(readings.offFrame.tileFetches).toEqual({ count: 0, ms: null });
	expect(readings.animationFrames.intervalMs?.count).toBeGreaterThan(0);
	expect(readings.animationFrames.refreshMs).toBeGreaterThan(0);
	expect(readings.animationFrames.missed).toBeGreaterThanOrEqual(
		readings.animationFrames.missedDuringStall ?? Number.NaN,
	);
});

test('“Copy readings” carries an item’s opening, mark by mark, and a dragged box as an edit from its pointer-up to the frame submitted for it', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/pages/tasks/pages-t1?project=pages&perf=1');
	await ready(page);
	await expect
		.poll(async () => (await copyReadings(page)).spans?.open.at(-1)?.complete ?? false)
		.toBe(true);
	const open = (await copyReadings(page)).spans.open.at(-1)!;
	expect(open.canvas).toBe('labeling canvas');
	expect(open.marks.map((mark) => mark.name)).toEqual([
		'label table arrived',
		'columns read',
		'first frame submitted',
		'fills ready',
		'masks ready',
		'settled',
	]);
	const times = open.marks.map((mark) => mark.ms);
	expect(times).toEqual(times.toSorted((a, b) => a - b));
	expect((await copyReadings(page)).spans.edit).toEqual([]);

	// The figure's box, chosen and dragged by its middle: the pointer-up commits the move.
	await clickImage(page, FIGURE);
	const from = await onScreen(page, FIGURE);
	const to = await onScreen(page, { x: FIGURE.x + 12, y: FIGURE.y + 8 });
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.mouse.up();
	await expect.poll(async () => (await copyReadings(page)).spans.edit.length).toBe(1);
	const edit = (await copyReadings(page)).spans.edit[0]!;
	expect(edit.canvas).toBe('labeling canvas');
	expect(edit.marks.map((mark) => mark.name)).toEqual(['pointer-up', 'frame submitted']);
	expect(edit.marks[1]!.ms).toBeGreaterThanOrEqual(0);
	expect(Object.keys(edit.frame ?? {})).toEqual([
		'prepareMs',
		'uploadMs',
		'uploadCalls',
		'uploadBytes',
		'encodeMs',
	]);

	// A release on the canvas that changes nothing (of a press begun beside it), and at once a rebuild from another
	// cause (the box, still chosen, deleted from the keyboard): the shapes are built again, and that is no edit.
	const rebuilds = async () => (await canvasReading(page, 'labeling canvas')).rebuilds ?? 0;
	const built = await rebuilds();
	const nowhere = await onScreen(page, { x: 140, y: 60 });
	const heading = await page.getByRole('heading', { name: NAME }).first().boundingBox();
	if (!heading) throw new Error('the item has no heading');
	await page.mouse.move(heading.x + 2, heading.y + 2);
	await page.mouse.down();
	await page.mouse.move(nowhere.x, nowhere.y, { steps: 3 });
	await page.mouse.up();
	await page.keyboard.press('Delete');
	await expect.poll(rebuilds).toBeGreaterThan(built);
	expect((await copyReadings(page)).spans.edit).toHaveLength(1);
});

test('with perf=1 each frame of a pan waits from its own pointer event, not from the one before', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/pages/tasks/pages-t1?project=pages&perf=1');
	await ready(page);
	await fitted(page);
	await page.getByRole('button', { name: 'Pan', exact: true }).click();
	const box = await page.locator('canvas').first().boundingBox();
	if (!box) throw new Error('the canvas has no box');
	const before = (await canvasReading(page, 'labeling canvas')).phases.wait.ms?.count ?? 0;
	// Twenty steps a tenth of a second apart: a frame's wait is the time from its own step to its work beginning.
	const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	for (let step = 1; step <= 20; step += 1) {
		await page.mouse.move(from.x + step * 3, from.y + step * 2);
		await page.waitForTimeout(100);
	}
	await page.mouse.up();
	const wait = (await canvasReading(page, 'labeling canvas')).phases.wait.ms!;
	expect(wait.count - before).toBeGreaterThanOrEqual(20);
	expect(wait.median).toBeLessThan(50);
});

/** Serve `picture` (a PNG) as every picture the viewer signs, from now on: the item's page and its filmstrip. */
async function servePicture(page: Page, picture: Uint8Array): Promise<void> {
	await page.unroute(/\/signed-media\/[\w-]+$/);
	await page.route(/\/signed-media\/[\w-]+$/, (route) =>
		route.request().method() === 'GET'
			? route.fulfill({
					body: Buffer.from(picture),
					headers: { 'content-type': 'image/png', 'cache-control': 'no-store' },
				})
			: route.fallback(),
	);
}

/** Set the image stage's view (`#lib/media/image/test-hooks.ts`): image pixels per CSS pixel, where the picture's
 *  origin is on the stage's canvas in CSS pixels, and a turn in radians of the picture's drawing alone; with the pointer
 *  off the canvas, so no hover is drawn. Answers where the stage's canvas is on the page. */
async function stageView(
	page: Page,
	view: { zoom: number; panX: number; panY: number; turn?: number },
): Promise<{ x: number; y: number }> {
	await page.mouse.move(0, 0);
	const set = await page.evaluate(
		(v) =>
			(
				globalThis as unknown as { __workbenchStageView: (v: unknown) => number }
			).__workbenchStageView(v),
		view,
	);
	expect(set).toBe(1);
	const box = await page.getByTestId('image-stage-picture').boundingBox();
	if (!box) throw new Error('the picture has no box');
	return { x: box.x, y: box.y };
}

/** Each channel of `a` within `by` of `b`'s. */
const near = (a: Rgb, b: Rgb, by: number): boolean =>
	a.every((c, i) => Math.abs(c - (b[i] ?? 0)) <= by);

test('a picture is sized before any texture is made: within the GPU’s limits it is one texture of its own size; one wider than the largest texture, or past the stage’s memory bound, is one texture drawn smaller, and the stage says both sizes; no GPU error is raised', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// Every texture the page makes, by its size and format: the picture's is the one in `rgba8unorm-srgb`.
	await page.addInitScript(() => {
		const made: [number, number][] = [];
		(window as unknown as { __pictures: typeof made }).__pictures = made;
		const create = GPUDevice.prototype.createTexture;
		GPUDevice.prototype.createTexture = function (
			this: GPUDevice,
			descriptor: GPUTextureDescriptor,
		) {
			const size = descriptor.size;
			const [w = 1, h = 1] =
				Symbol.iterator in Object(size)
					? [...(size as Iterable<number>)]
					: [(size as GPUExtent3DDict).width, (size as GPUExtent3DDict).height];
			if (descriptor.format === 'rgba8unorm-srgb') made.push([w, h]);
			return create.call(this, descriptor);
		};
	});
	const stage = page.getByTestId('image-stage');
	const smaller = page.getByTestId('image-stage-smaller');
	const pictures = () =>
		page.evaluate(() => (window as unknown as { __pictures: [number, number][] }).__pictures);

	await openItem(page);
	await expect(stage).toHaveAttribute('data-drawn', '160x160');
	await expect(stage).toHaveAttribute('data-natural', '160x160');
	await expect(smaller).toHaveCount(0);
	expect(await pictures()).toEqual([[160, 160]]);

	// The size the stage computes, on this adapter's own largest texture and the bound in force.
	const limit = await page.evaluate(
		async () => (await navigator.gpu.requestAdapter())!.limits.maxTextureDimension2D,
	);
	const drawnAt = (w: number, h: number, bytes: number): [number, number] => {
		const scale = Math.min(1, limit / Math.max(w, h), Math.sqrt(bytes / ((w * h * 16) / 3)));
		return [Math.min(limit, Math.floor(w * scale)), Math.min(limit, Math.floor(h * scale))];
	};

	// Wider than the largest texture the device can make.
	const wide: [number, number] = [limit + 64, 24];
	await servePicture(
		page,
		png(...wide, (x) => [x % 256, 90, 160]),
	);
	await page.reload();
	await ready(page);
	const [ww, wh] = drawnAt(...wide, 2 ** 30);
	await expect(stage).toHaveAttribute('data-natural', `${wide[0]}x${wide[1]}`);
	await expect(stage).toHaveAttribute('data-drawn', `${ww}x${wh}`);
	expect(ww).toBe(limit);
	await expect(smaller).toHaveText(`Shown at ${ww} × ${wh} of ${wide[0]} × ${wide[1]} pixels`);
	expect(await pictures()).toEqual([[ww, wh]]);

	// Past the stage's memory bound, lowered for the test: the software adapter's largest texture, 8192 a side, holds
	// 358 MB with its mipmaps, short of the 1 GiB the stage allows a picture.
	const bound = 2 ** 18;
	await page.addInitScript((b) => Object.assign(globalThis, { __workbenchPictureBytes: b }), bound);
	await servePicture(
		page,
		png(400, 400, (x, y) => [x % 256, y % 256, 120]),
	);
	await page.reload();
	await ready(page);
	const [bw, bh] = drawnAt(400, 400, bound);
	await expect(stage).toHaveAttribute('data-natural', '400x400');
	await expect(stage).toHaveAttribute('data-drawn', `${bw}x${bh}`);
	expect(bw).toBeLessThan(400);
	await expect(smaller).toHaveText(`Shown at ${bw} × ${bh} of 400 × 400 pixels`);
	expect(await pictures()).toEqual([[bw, bh]]);
});

test('a 1-pixel black and white checker drawn smaller reads as the grey of its light’s average, 188 and not 128, at half size, and smaller still it stays that grey, turned a quarter as flat', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const SIDE = 512;
	await servePicture(
		page,
		png(SIDE, SIDE, (x, y) => ((x + y) % 2 === 0 ? [0, 0, 0] : [255, 255, 255])),
	);
	await openItem(page);
	await fitted(page);
	// Image points 170 to 500 a side: clear of the item's labels (within 150) and of the picture's own edge. Each view
	// fails on its own defect: at half size, a texture that averages code values rather than light (128); at 0.3, a
	// picture with no mipmaps, whose texels alias; turned a quarter at 0.3, a filter chosen from each screen axis's own
	// texture axis, which reads a turned picture's footprint as nothing and samples it unfiltered.
	const [from, to] = [170, 500];
	for (const view of [
		{ zoom: 0.5, panX: 10, panY: 10 },
		{ zoom: 0.3, panX: 21.7, panY: 18.2 },
		{ zoom: 0.3, panX: 181.7, panY: 18.2, turn: Math.PI / 2 },
	]) {
		const at = await stageView(page, view);
		// Turned a quarter clockwise about the picture's origin, image (x, y) is drawn at origin + zoom · (−y, x).
		const left = view.turn ? view.panX - to * view.zoom : view.panX + from * view.zoom;
		const clip = {
			x: Math.ceil(at.x + left),
			y: Math.ceil(at.y + view.panY + from * view.zoom),
			width: Math.floor((to - from) * view.zoom),
			height: Math.floor((to - from) * view.zoom),
		};
		const read = await pixelsIn(page, clip);
		const off = read.filter((rgb) => !near(rgb, [188, 188, 188], 2));
		expect(
			off.length,
			`at ${JSON.stringify(view)}, pixels not 188: ${JSON.stringify(off.slice(0, 5))}`,
		).toBe(0);
	}
});

test('a picture magnified 8 times is drawn as sharp pixels, and a click on a drawn pixel’s centre places a point in that pixel', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// 8 × 8 pixels, each its own colour: within the item's first label's corner (10, 10).
	const SIDE = 8;
	const colour = (x: number, y: number): Rgb => [
		20 + x * 30,
		20 + y * 30,
		230 - ((x * 5 + y * 3) % 8) * 25,
	];
	await servePicture(page, png(SIDE, SIDE, colour));
	await openItem(page);
	await fitted(page);
	const ZOOM = 8;
	/** The colour drawn in the middle 6 × 6 of the screen square of each picture pixel, or null where that square is not
	 *  of one colour. `square(i, j)` is that square's top left on the page. */
	const drawn = async (square: (i: number, j: number) => { x: number; y: number }) => {
		const out: (Rgb | null)[][] = [];
		for (let j = 0; j < SIDE; j++) {
			const row: (Rgb | null)[] = [];
			for (let i = 0; i < SIDE; i++) {
				const { x, y } = square(i, j);
				const read = await pixelsIn(page, {
					x: x + 1,
					y: y + 1,
					width: ZOOM - 2,
					height: ZOOM - 2,
				});
				const first = read[0]!;
				row.push(read.every((rgb) => near(rgb, first, 1)) ? first : null);
			}
			out.push(row);
		}
		return out;
	};
	const expected = Array.from({ length: SIDE }, (_, j) =>
		Array.from({ length: SIDE }, (_, i) => colour(i, j)),
	);
	const sameAs = (read: (Rgb | null)[][]) =>
		read.every((row, j) => row.every((rgb, i) => rgb !== null && near(rgb, expected[j]![i]!, 2)));

	const flat = await stageView(page, { zoom: ZOOM, panX: 40, panY: 40 });
	const flatSquare = (i: number, j: number) => ({
		x: flat.x + 40 + i * ZOOM,
		y: flat.y + 40 + j * ZOOM,
	});
	expect(sameAs(await drawn(flatSquare))).toBe(true);

	// A point on the centre of pixel (5, 2), and one on pixel (3, 6).
	const status = page.getByTestId('annotate-status');
	const place = async (at: { x: number; y: number }, count: number) => {
		await page.keyboard.press('d');
		await page.mouse.click(at.x + ZOOM / 2, at.y + ZOOM / 2);
		// The class picker opens on the point, its filter focused: Enter picks the first class.
		await expect(page.getByTestId('class-picker')).toBeVisible();
		await page.keyboard.press('Enter');
		await expect(status).toContainText(`${count} annotations`);
		// Nothing selected, so the next click places rather than lets go of this point.
		await page.keyboard.press('Escape');
	};
	await place(flatSquare(5, 2), 3);
	await place(flatSquare(3, 6), 4);
	const save = saved(page);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as { inserts: { x: number; y: number }[] };
	expect(body.inserts.map((p) => [Math.floor(p.x), Math.floor(p.y)])).toEqual([
		[5, 2],
		[3, 6],
	]);
});

test('the brightness, contrast and saturation sliders draw the picture as their formulas give it, saturation by Rec. 709’s weights, and one step of a slider is one uniform written and the picture’s one pass drawn', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// Every buffer and texture write and every render pass begun, on any device of the page.
	await page.addInitScript(() => {
		const count = { writes: 0, passes: 0 };
		(window as unknown as { __gpuCalls: typeof count }).__gpuCalls = count;
		const wrap = <T extends object>(proto: T, name: keyof T, key: keyof typeof count) => {
			const original = proto[name] as (...args: unknown[]) => unknown;
			Object.assign(proto, {
				[name](this: unknown, ...args: unknown[]) {
					count[key] += 1;
					return original.apply(this, args);
				},
			});
		};
		wrap(GPUQueue.prototype, 'writeBuffer', 'writes');
		wrap(GPUQueue.prototype, 'writeTexture', 'writes');
		wrap(GPUQueue.prototype, 'copyExternalImageToTexture', 'writes');
		wrap(GPUCommandEncoder.prototype, 'beginRenderPass', 'passes');
	});
	const COLOUR: Rgb = [200, 120, 60];
	await servePicture(
		page,
		png(SIZE, SIZE, () => COLOUR),
	);
	await openItem(page);
	// Left of the item's labels, which begin at x = 10.
	const at = await onScreen(page, { x: 4, y: 80 });
	await page.mouse.move(0, 0);
	await expect.poll(() => pixelAt(page, at.x, at.y)).toEqual(COLOUR);

	await page.getByRole('button', { name: 'Image adjustments' }).click();
	const panel = page.getByTestId('image-adjust');
	const [brightness, contrast, saturation] = await panel.getByRole('slider').all();
	const calls = () =>
		page.evaluate(() => ({
			...(window as unknown as { __gpuCalls: { writes: number; passes: number } }).__gpuCalls,
		}));

	// One step, after the page settled.
	await brightness!.focus();
	let before = await calls();
	await expect
		.poll(async () => {
			const now = await calls();
			const same = now.writes === before.writes && now.passes === before.passes;
			before = now;
			return same;
		})
		.toBe(true);
	await page.keyboard.press('ArrowRight');
	await expect(panel.getByText('1.05')).toHaveCount(1);
	await expect.poll(() => pixelAt(page, at.x, at.y)).not.toEqual(COLOUR);
	const after = await calls();
	expect({ writes: after.writes - before.writes, passes: after.passes - before.passes }).toEqual({
		writes: 1,
		passes: 1,
	});

	// Brightness 1.2, contrast 1.4, saturation 0.5.
	for (let k = 0; k < 3; k++) await page.keyboard.press('ArrowRight');
	await contrast!.focus();
	for (let k = 0; k < 8; k++) await page.keyboard.press('ArrowRight');
	await saturation!.focus();
	for (let k = 0; k < 10; k++) await page.keyboard.press('ArrowLeft');
	await expect(panel.getByText('1.20')).toHaveCount(1);
	await expect(panel.getByText('1.40')).toHaveCount(1);
	await expect(panel.getByText('0.50')).toHaveCount(1);
	// Saturation, then contrast about the middle grey, then brightness, on the picture's encoded values.
	const [r, g, b] = COLOUR.map((c) => c / 255) as Rgb;
	const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
	const want = [r, g, b].map((c) => {
		const v = ((luma + (c - luma) * 0.5 - 0.5) * 1.4 + 0.5) * 1.2;
		return Math.round(Math.min(1, Math.max(0, v)) * 255);
	}) as Rgb;
	await expect.poll(async () => near(await pixelAt(page, at.x, at.y), want, 2)).toBe(true);
});
