import type { BrowserContext, Locator, Page, Request } from '@playwright/test';
import { AFTER_THE_WAIT_MS, adapterAnswersLate } from './adapter';
import { animationFrames, expect, test, callsOf, person, signIn, watchCsp } from './session';
import { openItems } from './rail';
import { canvasReading, copyReadings, rebuildsOf, storeReading } from './readings';
import { EDGE } from './ports';
import { asRecording } from './recording';
import { ipc } from './mock-annotations';
import type { MockIdentity } from './mock-oidc';
import type { Row } from './mock-projects';
import { pixelAt, pixelsIn } from './canvas-pixels';
import { png, type Rgb } from './png';
import { versionAt } from './table-at';
import {
	CASING,
	INSIDE,
	PROPOSAL,
	referenceCasing,
	referenceStrokes,
	strokeLayers,
	strokeMismatch,
	type ReferenceOutline,
} from '@workbench/image/outline-reference';
import { encodeMask } from '@workbench/image/mask-rle';

// The labeling canvas on the built app, drawn by the workbench's WebGPU renderer on Chromium's software adapter (the
// `webgpu` project in `playwright.config.ts`) under the app's real CSP. The item is `pages-t1` of the seeded `pages` project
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

/** Wait until the canvas says it takes input (`data-ready`, `aria-busy` off): the picture fitted, the annotations drawn
 *  and the controller attached. */
async function ready(page: Page): Promise<void> {
	await expect(page.getByTestId('canvas-region')).toHaveAttribute('data-ready', 'true');
}

/** Open the item's labeling page and wait for the canvas to be ready, and, beside it, for the filmstrip the queue's
 *  read fills: the canvas refits the picture when the strip takes its width, and a click aimed before that lands
 *  beside the shape. */
async function openItem(page: Page): Promise<void> {
	await page.goto('/projects/pages/tasks/pages-t1');
	await ready(page);
	await expect(
		page.getByRole('navigation', { name: 'Your claimed items' }).getByRole('link'),
	).toHaveCount(2);
}

/** Take off the figure what its class does not declare (what an import left), which its submit is refused for. */
async function dropProvenance(page: Page): Promise<void> {
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.first()
		.click();
	await page.getByRole('button', { name: 'Remove provenance' }).click();
	await page.getByRole('button', { name: 'Back to list' }).click();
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

/** End the canvas's autosave wait now, as if it had passed (`#lib/autosave-hooks.ts`): how many canvases were waiting.
 *  The suite's own wait is an hour (`e2e/app-config.json`), so no save lands unless a test asks for one. */
const autosaveNow = (page: Page): Promise<number> =>
	page.evaluate(() =>
		(globalThis as unknown as { __workbenchAutosaveNow: () => number }).__workbenchAutosaveNow(),
	);

/** The autosave the last edit started, run now: the canvas waits for one once its edit is drawn. */
async function autosave(page: Page): Promise<void> {
	await expect.poll(() => autosaveNow(page)).toBe(1);
}

/** Drag the caption by (`dx`, `dy`) image pixels with the select tool. */
async function moveCaption(page: Page, dx: number, dy: number): Promise<void> {
	await page.keyboard.press('v');
	await clickImage(page, CAPTION);
	await expect(page.getByTestId('annotation-detail')).toContainText('caption');
	const from = await onScreen(page, CAPTION);
	const to = await onScreen(page, { x: CAPTION.x + dx, y: CAPTION.y + dy });
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.mouse.up();
	await page.keyboard.press('Escape');
}

interface SaveBody {
	edits: ({ id: string } & Record<string, string>)[];
	inserts: ({ id: string; label: string; x: number } & Record<string, unknown>)[];
	geometry: { id: string; x: number; y: number }[];
	deletes: string[];
}

test('an item opens on the canvas from its queue, drawn by WebGPU under the CSP, every annotations call naming its project and task', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	const violations = await watchCsp(page);
	const calls = annotationCalls(page);
	await page.goto('/projects/pages?tab=items');

	await page.getByRole('link', { name: `Annotate ${NAME}` }).click();

	await expect(page).toHaveURL(/\/projects\/pages\/tasks\/pages-t1$/);
	await expect(page.getByTestId('annotate-count')).toContainText('2 annotations');
	await expect(page.getByTestId('image-stage')).toHaveAttribute('data-fitted', /^[\d.]+x[\d.]+$/);
	const list = page.getByTestId('annotation-list');
	await expect(list).toContainText('figure');
	await expect(list).toContainText('caption');
	await expect(page.getByRole('application', { name: CANVAS })).toBeVisible();
	// One line at the foot of the page: the project's state and its live updates, and no cell for the canvas's outcomes
	// while there is none.
	const bar = page.getByRole('region', { name: 'Status' });
	await expect(bar).toContainText('Live updates connected');
	await expect(page.getByTestId('canvas-notice')).toHaveCount(0);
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
	await page.goto('/projects/pages/tasks/pages-t1');

	const refusal = page.getByTestId('canvas-gpu-refusal');
	await expect(refusal).toContainText('WebGPU is required (no GPU adapter available)');
	await expect(refusal.getByRole('link', { name: 'Back to the project' })).toHaveAttribute(
		'href',
		'/projects/pages',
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
	const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
	await expect(help).toContainText('Press at the cursor');
	await expect(help).toContainText('Rectangle');
});

test('the keyboard’s cursor is drawn while the keyboard drives the canvas, and not on a canvas only a pointer used', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const cursor = page.getByTestId('canvas-cursor');
	const region = page.getByRole('application', { name: CANVAS });
	// A pointer's click on the picture, a tool chosen by its key and Escape: the canvas holds the focus, and no cursor.
	await clickImage(page, { x: 80, y: 70 });
	await expect(region).toBeFocused();
	await page.keyboard.press('b');
	await page.keyboard.press('Escape');
	await expect(region).toBeFocused();
	await expect(cursor).toHaveCount(0);
	// An arrow moves it, and it is drawn; a press of the pointer on the canvas takes it away again.
	await page.keyboard.press('ArrowRight');
	await expect(cursor).toBeVisible();
	await clickImage(page, { x: 80, y: 70 });
	await expect(cursor).toHaveCount(0);
	// A box drawn with the pointer, its class given by a digit in the picker: the picker hands the focus back to the
	// canvas, still the pointer's, and no cursor is drawn.
	await page.keyboard.press('b');
	const a = await onScreen(page, { x: 20, y: 20 });
	const b = await onScreen(page, { x: 60, y: 50 });
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y, { steps: 4 });
	await page.mouse.up();
	await expect(page.getByTestId('class-picker')).toBeVisible();
	await page.keyboard.press('1');
	await expect(page.getByTestId('class-picker')).toBeHidden();
	await expect(region).toBeFocused();
	await expect(cursor).toHaveCount(0);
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
	await expect(page.getByTestId('annotate-count')).toContainText('6 annotations');

	const save = saved(page);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as { inserts: { shape_type: string }[] };
	expect(body.inserts.map((i) => i.shape_type)).toEqual([
		'bbox',
		'keypoint',
		'polygon',
		'polyline',
	]);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	await page.reload();
	await expect(page.getByTestId('annotate-count')).toContainText('6 annotations');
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
	await expect(page.getByTestId('annotate-count')).toContainText('4 annotations');
	expect(
		Buffer.compare(await settledPixels(page, dot), dotBefore),
		'the point has no marker',
	).not.toBe(0);
	expect(
		Buffer.compare(await settledPixels(page, corner), cornerBefore),
		'the line is drawn as a box',
	).toBe(0);
});

test('a letter pressed in an open list of the side panel is the list’s, not a tool’s, and an arrow on the list’s switch leaves the selection alone', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const tools = page.getByRole('toolbar', { name: 'Labeling tools' });
	const chosen = tools.getByRole('button', { name: 'Select', exact: true });
	await expect(chosen).toHaveAttribute('aria-pressed', 'true');

	await page.getByLabel('Group annotations by column').focus();
	await page.keyboard.press('Enter');
	await expect(page.getByRole('listbox')).toBeVisible();
	await page.keyboard.press('b');
	await expect(chosen).toHaveAttribute('aria-pressed', 'true');
	await page.keyboard.press('Escape');
	await expect(page.getByRole('listbox')).toHaveCount(0);

	await page.getByRole('radio', { name: 'List' }).focus();
	await page.keyboard.press('ArrowRight');
	await expect(page.getByRole('radio', { name: 'Table' })).toBeFocused();
	await expect(page.getByTestId('annotation-detail')).toHaveCount(0);
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('annotation-table')).toBeVisible();
});

test('a box drawn with the mouse is saved and read back after a reload, and the history lists the save and travels to the one before @journey-label', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const history = page.getByTestId('version-history');
	await history.getByRole('button', { name: 'History' }).click();
	await expect(history.getByRole('button', { name: /^v\d/ })).toHaveCount(1);
	const listed = page.getByTestId('annotation-list').getByRole('button');
	// What is no box is one a pixel high on the screen, however long; one of 4 by 4 of the picture's pixels is seen well.
	await page.keyboard.press('b');
	const slip = await onScreen(page, { x: 10, y: 150 });
	const end = await onScreen(page, { x: 150, y: 150 });
	await page.mouse.move(slip.x, slip.y);
	await page.mouse.down();
	await page.mouse.move(end.x, end.y + 1, { steps: 4 });
	await page.mouse.up();
	await drawBox(page, { x: 100, y: 20 }, { x: 104, y: 24 });
	await expect(listed).toHaveCount(3);
	await drawBox(page, { x: 100, y: 40 }, { x: 140, y: 80 });
	await expect(listed).toHaveCount(4);

	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	// The open panel reads the history again once the save lands: the new save is the current one, and who made it.
	await expect(history.getByRole('button', { name: /^v\d/ })).toHaveText([
		/^v2.*· current.+4$/,
		/^v1.*2$/,
	]);
	await history.getByRole('button', { name: /^v1/ }).click();
	await expect(history).toContainText('vs current: +2 −0 ~0');
	await page.reload();
	await expect(page.getByTestId('annotate-count')).toContainText('4 annotations');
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
	await page.goto('/projects/pages/tasks/pages-t1?perf=1');
	await ready(page);
	const layers = async () => (await storeReading(page)).kinds['labels'] ?? 0;
	expect(await layers()).toBe(1);

	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);
	// The box is the canvas's own delta: nothing was read or written for it, and the layer is the one read at opening.
	expect(sinces()).toEqual([null]);
	expect(await layers()).toBe(1);

	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(3);
	await expect(page.getByTestId('annotate-count')).toContainText('3 annotations');
	// One read of the whole work, at opening; after the save only the rows changed since the revision held.
	expect(sinces()).toEqual([null, '1']);
	// The layer moved: the store holds one entry of the item's labels, at the revision the save wrote.
	expect(await layers()).toBe(1);
	await page.reload();
	await expect(page.getByTestId('annotate-count')).toContainText('3 annotations');
});

test('a box drawn, classed and undone twice before the autosave sends nothing and leaves the canvas saved, and redone it is the next autosave’s', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const posts = () =>
		seen
			.filter((req) => req.method() === 'POST')
			.map((req) => req.postDataJSON() as { edits: unknown[]; inserts: { label: string }[] });
	const seen = calls(page, `/api/annotations/${UNIT}?`);
	const refusals: number[] = [];
	page.on('response', (res) => {
		if (res.url().includes('/api/annotations/') && res.status() >= 400) refusals.push(res.status());
	});
	await openItem(page);
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	const list = page.getByTestId('annotation-list').getByRole('button');
	const draw = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
		await page.keyboard.press('b');
		const a = await onScreen(page, from);
		const b = await onScreen(page, to);
		await page.mouse.move(a.x, a.y);
		await page.mouse.down();
		await page.mouse.move(b.x, b.y, { steps: 4 });
		await page.mouse.up();
		await expect(page.getByTestId('class-picker')).toBeVisible();
		await page.keyboard.press('1');
		await expect(page.getByTestId('class-picker')).toHaveCount(0);
	};

	// A first box, classed and autosaved: the canvas has a save to report.
	await draw({ x: 70, y: 60 }, { x: 85, y: 80 });
	await autosave(page);
	await expect(saveState).toHaveText('Saved');
	await expect(list).toHaveCount(3);
	expect(posts()).toHaveLength(1);

	// A second, classed with a digit, then both undone: its class, then its draw.
	await draw({ x: 100, y: 60 }, { x: 115, y: 80 });
	const notice = page.getByTestId('canvas-notice');
	await expect(notice).toHaveText('Labeled “figure”');
	await page.keyboard.press('Control+z');
	// What the edit did is no longer said once it is undone.
	await expect(notice).toHaveCount(0);
	await page.keyboard.press('Control+z');
	await expect(list).toHaveCount(3);
	// The canvas holds nothing unsaved at once, so no autosave waits: nothing was sent and nothing refused.
	await expect(saveState).toHaveText('Saved');
	expect(await autosaveNow(page)).toBe(0);
	expect(posts()).toHaveLength(1);
	expect(refusals).toEqual([]);

	// Redone, the box and its class are the next autosave's: one insert carrying the class, and no edit.
	await page.keyboard.press('Control+y');
	await page.keyboard.press('Control+y');
	await expect(shapes).toContainText('4 annotations');
	await autosave(page);
	await expect.poll(() => posts().length).toBe(2);
	const [, second] = posts();
	expect(second?.edits).toEqual([]);
	expect(second?.inserts.map((row) => row.label)).toEqual([expect.stringMatching(/\S/)]);
	await expect(saveState).toHaveText('Saved');
	expect(refusals).toEqual([]);
	await page.reload();
	await expect(shapes).toContainText('4 annotations');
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

test('a box drawn and deleted before a save, whose delete is undone while the save is in flight, is still unsaved after it, and is the next save’s', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() === 'POST') await held;
		await route.continue();
	});
	const list = page.getByTestId('annotation-list').getByRole('button');
	await drawBox(page, { x: 100, y: 60 }, { x: 115, y: 80 });
	await drawBox(page, { x: 70, y: 60 }, { x: 85, y: 80 });
	await expect(list).toHaveCount(4);
	// The second box deleted: drawn and deleted since the last save, the save leaves it out.
	await page.keyboard.press('v');
	await clickImage(page, { x: 77, y: 70 });
	await expect(page.getByTestId('annotation-detail')).toBeVisible();
	await page.keyboard.press('Delete');
	await expect(list).toHaveCount(3);
	const first = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await first).postDataJSON() as { inserts: { x: number }[] };
	expect(body.inserts.map((i) => Math.round(i.x))).toEqual([100]);
	// While the save is held at the door, the delete undone: the box is back, and no save has carried it.
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	await page.keyboard.press('Control+z');
	await expect(shapes).toContainText('4 annotations');
	const reloaded = page.waitForResponse(
		(res) => res.request().method() === 'GET' && res.url().includes(`/api/annotations/${UNIT}?`),
	);
	release();
	await reloaded;
	await expect(shapes).toContainText('4 annotations');
	await expect(saveState).toContainText('Unsaved');

	await page.unroute(`**/api/annotations/${UNIT}?*`);
	const second = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const next = (await second).postDataJSON() as { inserts: { x: number }[] };
	expect(next.inserts.map((i) => Math.round(i.x))).toEqual([70]);
});

test('a drag of a saved box undone draws it where the item holds it, with nothing unsaved', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const saveState = page.getByTestId('canvas-save');
	// The baseline is taken after the same select and deselect the undo leaves, so only the drag could differ.
	await clickImage(page, CAPTION);
	await expect(page.getByTestId('annotation-detail')).toContainText('caption');
	await page.keyboard.press('Escape');
	await stageAlone(page);
	const before = await settledPixels(page);

	await clickImage(page, CAPTION);
	const from = await onScreen(page, CAPTION);
	const to = await onScreen(page, { x: CAPTION.x - 12, y: CAPTION.y - 10 });
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.mouse.up();
	await expect(saveState).toContainText('Unsaved');
	await expect.poll(async () => Buffer.compare(await pixels(page), before)).not.toBe(0);

	await page.keyboard.press('Control+z');
	await page.keyboard.press('Escape');
	await expect(saveState.filter({ hasText: 'Unsaved' })).toHaveCount(0);
	await expect.poll(async () => Buffer.compare(await pixels(page), before)).toBe(0);
});

test('a save that lands while the read of its rows after it is refused shows what it saved and takes no edits until the rows are read again, then saves an edit of a box drawn before it by its id', async ({
	page,
	context,
	consoleGuard,
}) => {
	await as(context, 'Annotator');
	consoleGuard.allowRefusal(
		403,
		/\/api\/annotator\/api\/annotations\//,
		'the spec refuses the read of the rows after a save',
	);
	await openItem(page);
	let refuse = false;
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		const req = route.request();
		if (req.method() === 'POST') refuse = true;
		else if (refuse && !req.url().includes('/versions'))
			return route.fulfill({ status: 403, json: { detail: 'not now' } });
		await route.continue();
	});
	const saveState = page.getByTestId('canvas-save');
	const detail = page.getByTestId('annotation-detail');
	const save = page.getByRole('button', { name: 'Save', exact: true });
	// A box drawn and a field edit: the caption relabelled with the class key 1.
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await page.keyboard.press('v');
	await clickImage(page, CAPTION);
	await expect(detail).toContainText('caption');
	await page.keyboard.press('1');
	await expect(saveState).toContainText('Unsaved');
	const first = saved(page);
	await save.click();
	const drawn = ((await first).postDataJSON() as SaveBody).inserts[0]!.id;
	// The caption still reads what was saved; the canvas says it takes no edits, in the status bar, and none is taken.
	await expect(
		page.getByRole('region', { name: 'Status' }).getByTestId('canvas-notice'),
	).toHaveText(
		'Saved, but the item could not be read again: it takes no edits until it is. Come back to this window to read it again.',
	);
	await expect(saveState).toHaveText(
		'Saved, but the item could not be read again: no edits until it is',
	);
	await expect(save).toBeHidden();
	await page.keyboard.press('Escape');
	await expect(page.getByTestId('annotation-list')).toContainText('figure');
	await expect(page.getByTestId('annotation-list')).not.toContainText('caption');

	// Back at the window, the rows are read: the canvas takes edits again, with nothing unsaved.
	refuse = false;
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await expect(page.getByTestId('canvas-notice')).toHaveText('This item was read again.');
	await expect(saveState).toHaveText('Saved');
	await expect(save).toBeDisabled();
	// The box drawn before the save is a saved row now: its relabel is an edit of it by its id.
	await clickImage(page, { x: 120, y: 40 });
	await expect(detail).toContainText('figure');
	await page.keyboard.press('2');
	await expect(saveState).toContainText('Unsaved');
	const second = saved(page);
	await save.click();
	const body = (await second).postDataJSON() as SaveBody;
	expect(body.inserts).toEqual([]);
	expect(body.edits).toEqual([{ id: drawn, label: 'caption' }]);
});

/** Thirty labels of `classes` and three proposals, on whatever item of the unit is opened next. */
async function holdMany(page: Page, classes: readonly string[]): Promise<void> {
	const rows: Row[] = Array.from({ length: 33 }, (_, k) =>
		shape({
			id: `r${k}`,
			shape_type: 'bbox',
			x: 10 + (k % 6) * 25,
			y: 10 + Math.floor(k / 6) * 20,
			width: 15,
			height: 12,
			label: classes[k % classes.length]!,
			...(k < 3
				? {
						status: 'prediction',
						source: 'model:stand-in-detector',
						model_version: '1',
						confidence: 0.5,
					}
				: {}),
		}),
	);
	await holding(page, () => rows);
}

/** What the person came to press stands whole, and the annotations keep room for three of them, `seen` of it in the
 *  window. */
async function pressable(page: Page, buttons: readonly string[], seen = 1): Promise<void> {
	for (const id of buttons) await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
	const room = page.getByTestId('annotation-list-scroller');
	await expect(room).toBeInViewport({ ratio: seen });
	const [entry, all] = await room.evaluate((el) => [
		Math.min(...[...el.querySelectorAll('li')].map((one) => one.offsetHeight)),
		el.clientHeight,
	]);
	expect(all).toBeGreaterThanOrEqual(3 * entry!);
}

test('at 1280 by 720 the task’s buttons and a refusal stand whole over thirty labels, and the list keeps room for three of them with more than one picked too', async ({
	consoleGuard,
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1280, height: 720 });
	await as(context, 'Annotator');
	const events = /\/tasks\/estate-page\/events/;
	consoleGuard.allowRefusal(409, events, 'the test refuses the submit');
	const detail = `The item cannot be submitted: ${'class Seal may be on it once, and it is there six times; '.repeat(6)}`;
	await page.route(events, (route) =>
		route.fulfill({ status: 409, contentType: 'application/problem+json', json: { detail } }),
	);
	await holdMany(page, ['Map', 'Seal']);
	await page.goto('/projects/estate/tasks/estate-page');
	await ready(page);
	await expect(page.getByTestId('guide-classes')).toBeVisible();
	await pressable(page, ['keep-all-proposals', 'remove-all-proposals', 'task-release']);
	// The guide gives way until the rest is in the window, and keeps its heading.
	expect(
		await page
			.getByTestId('annotation-sidebar')
			.evaluate((el) => el.scrollHeight - el.clientHeight),
	).toBe(0);
	await expect(
		page.getByTestId('task-guide').getByRole('button', { name: 'How to label' }),
	).toBeInViewport({ ratio: 1 });

	const entries = page.getByTestId('annotation-list').getByRole('listitem');
	for (const k of [0, 1])
		await entries
			.nth(k)
			.getByRole('button')
			.first()
			.click({ modifiers: ['Control'] });
	await expect(page.getByTestId('bulk-actions')).toContainText('2 selected');
	// The actions on both are in there too, and the end of the list is then a scroll away.
	await pressable(page, ['keep-all-proposals', 'remove-all-proposals', 'task-release'], 0.7);
	await page.keyboard.press('Escape');

	await page.getByTestId('keep-all-proposals').click();
	await page.getByTestId('task-submit').click();
	const refusal = page.getByTestId('task-failure');
	await expect(refusal).toContainText('The item cannot be submitted');
	await expect(refusal).toBeInViewport({ ratio: 1 });
	expect((await refusal.boundingBox())!.height).toBeGreaterThanOrEqual(48);
	await pressable(page, ['task-submit', 'task-release']);
});

test('at 1280 by 720 a reviewer’s buttons stand whole over thirty labels, and an open one keeps its room before the Layers', async ({
	page,
	context,
}) => {
	await page.setViewportSize({ width: 1280, height: 720 });
	await as(context, 'Reviewer');
	await holdMany(page, ['figure', 'caption']);
	await page.goto('/projects/judging/tasks/judging-a?pass=review');
	await ready(page);
	const buttons = ['task-accept', 'task-fix_and_accept', 'task-request_changes'];
	await expect(page.getByTestId('annotation-list')).toBeVisible();
	await pressable(page, buttons);
	await page.getByTestId('keep-all-proposals').click();

	await page
		.getByTestId('annotation-list')
		.getByRole('listitem')
		.nth(4)
		.getByRole('button')
		.first()
		.click();
	await expect(page.getByTestId('annotation-detail')).toBeVisible();
	const room = page.getByTestId('sidebar-annotations');
	expect((await room.boundingBox())!.height).toBeGreaterThanOrEqual(240);
	for (const id of buttons) await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
	await expect(
		page.getByTestId('layer-panel').getByRole('button', { name: 'Layers' }),
	).toBeInViewport({ ratio: 1 });
});

test('a shape selected before an autosave stays selected after it lands, and a digit then relabels it in the next save', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const saveState = page.getByTestId('canvas-save');
	const detail = page.getByTestId('annotation-detail');
	await clickImage(page, CAPTION);
	await expect(detail).toContainText('caption');
	await page.keyboard.press('1');
	await expect(detail).toContainText('figure');
	await autosave(page);
	await expect(saveState).toHaveText('Saved');
	// Still selected after the save's reload: its inspector open, and the next digit is its.
	await expect(detail).toContainText('figure');
	const second = saved(page);
	await page.keyboard.press('2');
	await expect(detail).toContainText('caption');
	await autosave(page);
	const body = (await second).postDataJSON() as SaveBody;
	expect(body.edits).toEqual([{ id: 'cap-1', label: 'caption' }]);
});

test('a draw, a move and a class change the autosave saved are undone, the undo is the next save’s, and the item read again holds them undone', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	const detail = page.getByTestId('annotation-detail');
	const first = saved(page);
	// A box drawn and classed, the caption moved, the figure relabelled: four steps, saved by one autosave.
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await moveCaption(page, -12, -10);
	await clickImage(page, FIGURE);
	await expect(detail).toContainText('figure');
	await page.keyboard.press('2');
	await expect(detail).toContainText('caption');
	await page.keyboard.press('Escape');
	await autosave(page);
	const drawn = ((await first).postDataJSON() as SaveBody).inserts[0]!.id;
	await expect(saveState).toHaveText('Saved');
	await expect(shapes).toContainText('3 annotations');

	// All four undone after the save: the figure's class, the caption's place, the box's class and its drawing.
	const undone = saved(page);
	for (let k = 0; k < 4; k += 1) await page.keyboard.press('Control+z');
	await expect(shapes).toContainText('2 annotations');
	await expect(saveState).toContainText('Unsaved');
	await autosave(page);
	const body = (await undone).postDataJSON() as SaveBody;
	// The class back, and with it the attribute the other class does not have.
	expect(body.edits).toEqual([
		{
			id: 'fig-1',
			label: 'figure',
			metadata: '{"damaged":"false","provenance":{"source":"ocr","page":3}}',
		},
	]);
	expect(body.geometry.map((g) => [g.id, Math.round(g.x), Math.round(g.y)])).toEqual([
		['cap-1', 90, 100],
	]);
	expect(body.deletes).toEqual([drawn]);
	expect(body.inserts).toEqual([]);
	await expect(saveState).toHaveText('Saved');

	await page.reload();
	await expect(shapes).toContainText('2 annotations');
	await clickImage(page, FIGURE);
	await expect(detail).toContainText('figure');
});

test('steps undone after their save are redone, the redo the next save’s, the box drawn again under its own id', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	const detail = page.getByTestId('annotation-detail');
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await page.keyboard.press('v');
	await clickImage(page, FIGURE);
	await page.keyboard.press('2');
	await expect(detail).toContainText('caption');
	await page.keyboard.press('Escape');
	const first = saved(page);
	await autosave(page);
	const drawn = ((await first).postDataJSON() as SaveBody).inserts[0]!;
	await expect(saveState).toHaveText('Saved');
	for (let k = 0; k < 3; k += 1) await page.keyboard.press('Control+z');
	await expect(shapes).toContainText('2 annotations');
	await autosave(page);
	await expect(saveState).toHaveText('Saved');

	const redone = saved(page);
	for (let k = 0; k < 3; k += 1) await page.keyboard.press('Control+y');
	await expect(shapes).toContainText('3 annotations');
	await autosave(page);
	const body = (await redone).postDataJSON() as SaveBody;
	expect(body.inserts.map((row) => [row.id, row.label])).toEqual([[drawn.id, drawn.label]]);
	expect(body.edits).toMatchObject([{ id: 'fig-1', label: 'caption' }]);
	await expect(saveState).toHaveText('Saved');

	await page.reload();
	await expect(shapes).toContainText('3 annotations');
	await clickImage(page, FIGURE);
	await expect(detail).toContainText('caption');
});

test('a shape whose removal was saved is undone back under its own id, its attributes with it and the polygon it had been made', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	await clickImage(page, FIGURE);
	await expect(page.getByTestId('annotation-detail')).toContainText('figure');
	await page.keyboard.press('p');
	await page.keyboard.press('Delete');
	await expect(shapes).toHaveText('1 annotation');
	const removed = saved(page);
	await autosave(page);
	expect(((await removed).postDataJSON() as SaveBody).deletes).toEqual(['fig-1']);
	await expect(saveState).toHaveText('Saved');

	const back = saved(page);
	await page.keyboard.press('Control+z');
	await expect(shapes).toContainText('2 annotations');
	await autosave(page);
	const body = (await back).postDataJSON() as SaveBody;
	expect(
		body.inserts.map((row) => [
			row.id,
			row.label,
			row['metadata'],
			row['shape_type'],
			row['polygon'],
		]),
	).toEqual([
		[
			'fig-1',
			'figure',
			'{"damaged":"false","provenance":{"source":"ocr","page":3}}',
			'polygon',
			[10, 10, 60, 10, 60, 50, 10, 50],
		],
	]);
	await expect(saveState).toHaveText('Saved');
	await page.reload();
	await expect(shapes).toContainText('2 annotations');
});

test('an undo of a saved step whose shape another person’s save changed since is refused, and leaves their change', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await openItem(page);
	const saveState = page.getByTestId('canvas-save');
	const detail = page.getByTestId('annotation-detail');
	const notice = page.getByTestId('canvas-notice');
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	await expect(detail).toContainText('figure');
	await autosave(page);
	await expect(saveState).toHaveText('Saved');

	// Another person's save relabels every shape; the canvas, holding nothing unsaved, reads it.
	const elsewhere = await page.request.post(
		`${EDGE}/api/viewer/__work?${new URLSearchParams({ sub: who.sub, task: 'pages-t1', change: 'relabel-seal', told: '1' })}`,
	);
	expect(elsewhere.ok()).toBe(true);
	await expect(notice).toHaveText('This item was changed elsewhere: its work was read again.');
	await page.keyboard.press('Escape');
	const list = page.getByTestId('annotation-list');
	await expect(list).not.toContainText('figure');

	await page.keyboard.press('Control+z');
	await expect(notice).toHaveText(
		'This item was changed elsewhere since this step: undoing it would overwrite that change, so it was left as it is.',
	);
	await expect(list).not.toContainText('figure');
	await expect(list).toContainText('seal');
	await expect(saveState).toHaveText('Saved');
	expect(await autosaveNow(page)).toBe(0);
});

test('a move and a draw undone while their save is in flight are undone after it lands, and the next save sends the undo', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() === 'POST') await held;
		await route.continue();
	});
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	await moveCaption(page, -12, -10);
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	const first = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const drawn = ((await first).postDataJSON() as SaveBody).inserts[0]!.id;
	// While the save is held at the door: the box's class, its drawing and the move undone.
	for (let k = 0; k < 3; k += 1) await page.keyboard.press('Control+z');
	await expect(shapes).toContainText('2 annotations');
	const reloaded = page.waitForResponse(
		(res) => res.request().method() === 'GET' && res.url().includes(`/api/annotations/${UNIT}?`),
	);
	release();
	await reloaded;
	await expect(shapes).toContainText('2 annotations');
	await expect(saveState).toContainText('Unsaved');

	await page.unroute(`**/api/annotations/${UNIT}?*`);
	const second = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await second).postDataJSON() as SaveBody;
	expect(body.deletes).toEqual([drawn]);
	expect(body.geometry.map((g) => [g.id, Math.round(g.x), Math.round(g.y)])).toEqual([
		['cap-1', 90, 100],
	]);
	await page.reload();
	await expect(shapes).toContainText('2 annotations');
});

test('the tab hidden saves what is unsaved at once, and letting the item go saves it first', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const saveState = page.getByTestId('canvas-save');
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	await expect(saveState).toContainText('Unsaved');
	const hidden = saved(page);
	await page.evaluate(() => {
		Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
		document.dispatchEvent(new Event('visibilitychange'));
	});
	expect(((await hidden).postDataJSON() as SaveBody).edits).toEqual([
		{ id: 'cap-1', label: 'figure' },
	]);
	await expect(saveState).toHaveText('Saved');
	await page.evaluate(() => {
		Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
		document.dispatchEvent(new Event('visibilitychange'));
	});

	// An edit, then the item let go from the side panel: the save goes first, then the release.
	const order: string[] = [];
	page.on('request', (req) => {
		if (req.method() !== 'POST') return;
		if (req.url().includes(`/api/annotations/${UNIT}?`)) order.push('save');
		else if (req.url().includes('/tasks/pages-t1/')) order.push('release');
	});
	await page.keyboard.press('2');
	await expect(saveState).toContainText('Unsaved');
	await page.getByTestId('task-release').click();
	await expect.poll(() => order).toEqual(['save', 'release']);
});

/** What the canvas says when an undo would overwrite another person's change. */
const UNDO_CHANGED =
	'This item was changed elsewhere since this step: undoing it would overwrite that change, so it was left as it is.';

/** The canvas focused, so a key reaches its shortcuts rather than a field. */
const focusCanvas = (page: Page) => page.getByRole('application', { name: CANVAS }).focus();

/** Another person's save of the item's work, told to the open canvas (`told`) or not (`mock-projects.ts`). */
async function elsewhere(
	page: Page,
	who: MockIdentity,
	change: string,
	told = true,
): Promise<void> {
	const query = new URLSearchParams({
		sub: who.sub,
		task: 'pages-t1',
		change,
		...(told ? { told: '1' } : {}),
	});
	expect((await page.request.post(`${EDGE}/api/viewer/__work?${query}`)).ok()).toBe(true);
}

/** Draw a relation `caption_of` from the figure to the caption, by its two picks. */
async function relateFigureToCaption(page: Page): Promise<void> {
	await page.keyboard.press('Escape');
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	const relation = page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' });
	await relation.click();
	await clickImage(page, CAPTION);
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(1);
	// Disarmed, so the next click selects rather than starting another relation.
	await relation.click();
	await page.keyboard.press('Escape');
}

/** The figure's relations, as its inspector lists them (left open). */
async function figureLinks(page: Page): Promise<Locator> {
	await page.keyboard.press('Escape');
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	return page.getByRole('button', { name: 'Remove this link' });
}

const RELATION = { name: 'caption_of', from_shape: 'fig-1', to_shape: 'cap-1' };

test('a link’s target picked on the picture leaves the source selected, its panel, its handles and its keys alike', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const detail = page.getByTestId('annotation-detail');
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	await page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' }).click();
	await clickImage(page, CAPTION);
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(1);
	await expect(detail).toContainText('figure');
	// The target is named as the list names it, by its class and number, its id the tooltip.
	const end = page.getByTestId('link-end');
	await expect(end).toHaveText('→ caption #1');
	await expect(end).toHaveAttribute('title', 'cap-1');
	// The figure's handles: a drag by its middle moves it, and the caption stays where it is.
	const from = await onScreen(page, FIGURE);
	const to = await onScreen(page, { x: FIGURE.x + 20, y: FIGURE.y + 20 });
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.mouse.up();
	await expect(detail).toContainText('figure');
	// A digit relabels it too: the second class, caption.
	await page.keyboard.press('2');
	const save = saved(page);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as SaveBody;
	expect([body.geometry.map((g) => g.id), body.edits.map((e) => [e.id, e.label])]).toEqual([
		['fig-1'],
		[['fig-1', 'caption']],
	]);
});

test('a relation armed when the item stops taking edits is disarmed, and a click on a shape links nothing', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_FAILED',
		/\/api\/annotator\/api\/annotations\//,
		'the test loses the read after the save',
	);
	await as(context, 'Annotator');
	await openItem(page);
	await loseTheReadsAfterTheSave(page);
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	await page.keyboard.press('2');
	const relation = page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' });
	await relation.click();
	await expect(page.getByTestId('link-hint')).toBeVisible();
	// The save lands and the rows are not read again after it: the canvas takes no edit until they are.
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-notice')).toHaveText(UNREAD_SAID);
	await expect(page.getByTestId('link-hint')).toHaveCount(0);
	await clickImage(page, CAPTION);
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(0);
});

test('a link’s target is picked by its name chip as by its shape, the source staying selected', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	await page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' }).click();
	await page.getByTestId('name-chip').filter({ hasText: 'caption' }).click();
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(1);
	await expect(page.getByTestId('annotation-detail')).toContainText('figure');
});

test('a link’s target drawn inside its source is picked there, before the source’s body takes the press', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openHolding(page, () => [
		shape({
			id: 'fig',
			shape_type: 'bbox',
			x: 10,
			y: 10,
			width: 120,
			height: 120,
			label: 'figure',
		}),
		shape({ id: 'cap', shape_type: 'bbox', x: 50, y: 50, width: 30, height: 20, label: 'caption' }),
	]);
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	await page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' }).click();
	await clickImage(page, { x: 65, y: 60 });
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(1);
	await expect(page.getByTestId('annotation-detail')).toContainText('figure');
	const save = saved(page);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as SaveBody & { links: unknown[] };
	expect([body.links, body.geometry]).toEqual([
		[{ name: 'caption_of', from_shape: 'fig', to_shape: 'cap' }],
		[],
	]);
});

test('an armed relation links its source to one target after another, and Escape disarms it', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openHolding(page, () => [
		shape({ id: 'fig', shape_type: 'bbox', x: 10, y: 10, width: 50, height: 40, label: 'figure' }),
		shape({
			id: 'cap',
			shape_type: 'bbox',
			x: 90,
			y: 100,
			width: 60,
			height: 40,
			label: 'caption',
		}),
		shape({
			id: 'cap2',
			shape_type: 'bbox',
			x: 90,
			y: 20,
			width: 40,
			height: 30,
			label: 'caption',
		}),
	]);
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	const relation = page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' });
	await relation.click();
	await clickImage(page, { x: 120, y: 120 });
	await clickImage(page, { x: 110, y: 35 });
	const links = page.getByRole('button', { name: 'Remove this link' });
	await expect(links).toHaveCount(2);
	await expect(page.getByTestId('link-hint')).toContainText('target');
	// Escape lets go of the figure and of the relation: the next click on a caption chooses it, and links nothing.
	await page.keyboard.press('Escape');
	await expect(page.getByTestId('annotation-detail')).toHaveCount(0);
	await clickImage(page, { x: 120, y: 120 });
	await expect(page.getByTestId('annotation-detail')).toContainText('caption');
	await expect(page.getByTestId('link-hint')).toHaveCount(0);
	await expect(
		page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' }),
	).toHaveAttribute('aria-pressed', 'false');
	const save = saved(page);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as SaveBody & { links: unknown[] };
	expect(body.links).toEqual([
		{ name: 'caption_of', from_shape: 'fig', to_shape: 'cap' },
		{ name: 'caption_of', from_shape: 'fig', to_shape: 'cap2' },
	]);
});

test('a click on an armed relation’s source on the picture disarms it, as its name chip does, and a drag of it still moves it', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	const relation = page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' });
	await relation.click();
	await expect(page.getByTestId('link-hint')).toBeVisible();
	await clickImage(page, FIGURE);
	await expect(page.getByTestId('link-hint')).toHaveCount(0);
	await expect(relation).toHaveAttribute('aria-pressed', 'false');
	await expect(page.getByTestId('annotation-detail')).toContainText('figure');
	const saveState = page.getByTestId('canvas-save');
	await expect(saveState.filter({ hasText: 'Unsaved' })).toHaveCount(0);
	// A press that wanders 2 pixels before its release is a click too: it disarms, and moves nothing.
	await relation.click();
	const at = await onScreen(page, FIGURE);
	const figureChip = page.getByTestId('name-chip').filter({ hasText: 'figure' });
	const chipBefore = await figureChip.boundingBox();
	await page.mouse.move(at.x, at.y);
	await page.mouse.down();
	await page.mouse.move(at.x + 2, at.y, { steps: 2 });
	// Within a click's slop nothing moves: the shape, and the chip it carries, stay until the press is a drag.
	expect(await figureChip.boundingBox()).toEqual(chipBefore);
	await page.mouse.up();
	await expect(page.getByTestId('link-hint')).toHaveCount(0);
	await expect(saveState.filter({ hasText: 'Unsaved' })).toHaveCount(0);
	// Disarmed: a click on the caption now chooses it, and links nothing.
	await clickImage(page, CAPTION);
	await expect(page.getByTestId('annotation-detail')).toContainText('caption');
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(0);
	// Armed again from the figure, a drag by its middle moves it and leaves the relation armed.
	await page.keyboard.press('Escape');
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	await relation.click();
	const from = await onScreen(page, FIGURE);
	const to = await onScreen(page, { x: FIGURE.x + 20, y: FIGURE.y + 20 });
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.mouse.up();
	await expect(page.getByTestId('link-hint')).toBeVisible();
	const save = saved(page);
	await page.keyboard.press('Control+s');
	// The drag moved the figure, and no link was made by it: the save carries no links.
	const body = (await save).postDataJSON() as SaveBody & { links?: unknown[] };
	expect([body.geometry.map((g) => g.id), body.links]).toEqual([['fig-1'], undefined]);
});

test('a pen’s press on an armed relation’s source that wanders less than a pen’s slop is a click that disarms it, and the keyboard’s Space on it is one too', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	const relation = page.getByTestId('relations-panel').getByRole('button', { name: 'caption_of' });
	const hint = page.getByTestId('link-hint');
	const saveState = page.getByTestId('canvas-save');
	await relation.click();
	// A pen, through the browser's own input: pressed on the figure, moved 6 pixels, lifted.
	const at = await onScreen(page, FIGURE);
	const cdp = await page.context().newCDPSession(page);
	const pen = (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', x: number, buttons: number) =>
		cdp.send('Input.dispatchMouseEvent', {
			type,
			x,
			y: at.y,
			button: 'left',
			buttons,
			clickCount: 1,
			pointerType: 'pen',
		});
	await pen('mouseMoved', at.x, 0);
	await pen('mousePressed', at.x, 1);
	await pen('mouseMoved', at.x + 3, 1);
	await pen('mouseMoved', at.x + 6, 1);
	await pen('mouseReleased', at.x + 6, 0);
	await expect(hint).toHaveCount(0);
	await expect(saveState.filter({ hasText: 'Unsaved' })).toHaveCount(0);
	// The keyboard's cursor: armed again, the cursor moved onto the figure and Space pressed there.
	await relation.click();
	await page.getByRole('application', { name: CANVAS }).focus();
	for (const key of ['Shift+ArrowLeft', 'Shift+ArrowLeft', 'Shift+ArrowUp', 'Shift+ArrowUp'])
		await page.keyboard.press(key);
	await expect(hint).toBeVisible();
	await page.keyboard.press('Space');
	await expect(hint).toHaveCount(0);
	await expect(saveState.filter({ hasText: 'Unsaved' })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Remove this link' })).toHaveCount(0);
});

test('attributes set with å, ä and ö beside another, and autosaved, are undone and redone, though the annotator keeps them sorted, escaped and as text', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const detail = page.getByTestId('annotation-detail');
	const notice = page.getByTestId('canvas-notice');
	const saveState = page.getByTestId('canvas-save');
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	await detail.getByTestId('attr-damaged').check();
	await detail.getByTestId('attr-place').fill('Västerås');
	await autosave(page);
	await expect(saveState).toHaveText('Saved');

	const undone = saved(page);
	await focusCanvas(page);
	await page.keyboard.press('Control+z');
	await expect(detail.getByTestId('attr-place')).toHaveValue('');
	await page.keyboard.press('Control+z');
	await expect(detail.getByTestId('attr-damaged')).not.toBeChecked();
	await expect(notice.filter({ hasText: UNDO_CHANGED })).toHaveCount(0);
	await autosave(page);
	const body = (await undone).postDataJSON() as SaveBody;
	expect(body.edits.map((e) => [e.id, JSON.parse(e['metadata'] ?? '{}')])).toEqual([
		['fig-1', { damaged: 'false', provenance: { source: 'ocr', page: 3 } }],
	]);
	await expect(saveState).toHaveText('Saved');

	await page.keyboard.press('Control+y');
	await page.keyboard.press('Control+y');
	await expect(detail.getByTestId('attr-place')).toHaveValue('Västerås');
	await expect(detail.getByTestId('attr-damaged')).toBeChecked();
	await expect(notice.filter({ hasText: 'changed elsewhere' })).toHaveCount(0);
});

test('a saved shape with a relation, removed and saved, then undone and redone, leaves nothing to save, and undone again brings its relation back in a save that lands', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	const notice = page.getByTestId('canvas-notice');
	await relateFigureToCaption(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	await clickImage(page, FIGURE);
	await page.keyboard.press('Delete');
	await expect(shapes).toHaveText('1 annotation');
	await autosave(page);
	await expect(saveState).toHaveText('Saved');

	await page.keyboard.press('Control+z');
	await expect(shapes).toContainText('2 annotations');
	await page.keyboard.press('Control+Shift+z');
	await expect(shapes).toHaveText('1 annotation');
	// The shape and its relation are gone again, as the item holds them: nothing to save, and no save refused.
	await expect(saveState.filter({ hasText: 'Unsaved' })).toHaveCount(0);
	expect(await autosaveNow(page)).toBe(0);

	const back = saved(page);
	await page.keyboard.press('Control+z');
	await expect(shapes).toContainText('2 annotations');
	await autosave(page);
	const body = (await back).postDataJSON() as SaveBody & { links?: unknown[] };
	expect([body.inserts.map((r) => r.id), body.links]).toEqual([['fig-1'], [RELATION]]);
	await expect(saveState).toHaveText('Saved');
	await expect(notice.filter({ hasText: 'failed' })).toHaveCount(0);
	await page.reload();
	await expect(await figureLinks(page)).toHaveCount(1);
});

test('a relation drawn and one of its shapes removed before the save saves the removal, and the relation goes with the shape', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await relateFigureToCaption(page);
	await clickImage(page, CAPTION);
	await page.keyboard.press('Delete');
	const save = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await save).postDataJSON() as SaveBody & { links?: unknown[] };
	expect([body.deletes, body.links ?? []]).toEqual([['cap-1'], []]);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	// The removal undone brings the caption back, and the relation drawn with it.
	await page.keyboard.press('Control+z');
	await expect(await figureLinks(page)).toHaveCount(1);
});

test('a removal of a shape with a relation undone while its save is in flight brings the shape back with its relation, which the next save sends', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	await relateFigureToCaption(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() === 'POST') await held;
		await route.continue();
	});
	await clickImage(page, FIGURE);
	await page.keyboard.press('Delete');
	const removal = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	expect(((await removal).postDataJSON() as SaveBody).deletes).toEqual(['fig-1']);
	await page.keyboard.press('Control+z');
	const reloaded = page.waitForResponse(
		(res) => res.request().method() === 'GET' && res.url().includes(`/api/annotations/${UNIT}?`),
	);
	release();
	await reloaded;
	await expect(shapes).toContainText('2 annotations');
	await expect(saveState).toContainText('Unsaved');
	await expect(await figureLinks(page)).toHaveCount(1);

	await page.unroute(`**/api/annotations/${UNIT}?*`);
	const again = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await again).postDataJSON() as SaveBody & { links?: unknown[] };
	expect([body.inserts.map((r) => r.id), body.links]).toEqual([['fig-1'], [RELATION]]);
	await page.reload();
	await expect(await figureLinks(page)).toHaveCount(1);
});

/** End the session before a save, so the save is refused and the shell offers to sign in again, then sign in again. */
async function signInAgainAfterARefusedSave(
	page: Page,
	who: MockIdentity,
	between?: () => Promise<void>,
): Promise<void> {
	await fault(page, who, `/api/annotations/${UNIT}`, 'unauthorized-write');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-save')).toContainText('Not saved: your session ended');
	await fault(page, who, `/api/annotations/${UNIT}`, 'clear');
	await between?.();
	await page.getByTestId('session-prompt').getByRole('button', { name: 'Sign in again' }).click();
	await expect(page).toHaveURL(/\/tasks\/pages-t1$/);
	await ready(page);
}

test('a relation drawn and not saved comes back after signing in again, and the edits put back are no longer kept, so a later reload does not bring them back', async ({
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
	const notice = page.getByTestId('canvas-notice');
	await relateFigureToCaption(page);
	await signInAgainAfterARefusedSave(page, who);
	await expect(notice).toHaveText('Your unsaved edits are back. Save to keep them.');
	const links = await figureLinks(page);
	await expect(links).toHaveCount(1);

	// The relation removed again: nothing is unsaved, and nothing is kept to come back.
	await links.click();
	await expect(links).toHaveCount(0);
	await expect(page.getByTestId('canvas-save').filter({ hasText: 'Unsaved' })).toHaveCount(0);
	await page.reload();
	await ready(page);
	await expect(await figureLinks(page)).toHaveCount(0);
	await expect(notice.filter({ hasText: 'are back' })).toHaveCount(0);
});

test('edits kept through signing in again on a shape another person removed meanwhile are said not to be kept', async ({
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
	await clickImage(page, FIGURE);
	await page.keyboard.press('2');
	await autosave(page);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	await signInAgainAfterARefusedSave(page, who, () =>
		elsewhere(page, who, 'remove-caption', false),
	);
	await expect(page.getByTestId('canvas-notice')).toContainText(
		'Your edits to 1 shape the other save removed were not kept.',
	);
	await expect(page.getByTestId('annotate-count')).toHaveText('1 annotation');
});

test('a page closed with unsaved edits sends them from its pagehide at once, as a keepalive request with a proof signed ahead, which the annotator takes', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// Every request the page sends through `fetch`, with whether it was to outlive the page.
	await page.addInitScript(() => {
		const sent: { url: string; method: string; keepalive: boolean }[] = [];
		(window as unknown as { __sent: typeof sent }).__sent = sent;
		const send = window.fetch.bind(window);
		window.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
			sent.push({
				url: String(input instanceof Request ? input.url : input),
				method: init?.method ?? 'GET',
				keepalive: init?.keepalive === true,
			});
			return send(input, init);
		}, window.fetch);
	});
	await openItem(page);
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	await expect(page.getByTestId('canvas-save')).toContainText('Unsaved');
	// The proof is signed ahead by WebCrypto once the canvas holds unsaved edits (`#lib/autosave-hooks.ts`).
	await expect
		.poll(() =>
			page.evaluate(() =>
				(
					globalThis as unknown as { __workbenchLeavingSigned: () => number }
				).__workbenchLeavingSigned(),
			),
		)
		.toBe(1);
	const landed = page.waitForResponse(
		(res) => res.request().method() === 'POST' && res.url().includes(`/api/annotations/${UNIT}?`),
	);
	// What the page sends while its `pagehide` runs: after it the browser runs nothing more of the page.
	const sentAtOnce = await page.evaluate(() => {
		const sent = (
			window as unknown as { __sent: { url: string; method: string; keepalive: boolean }[] }
		).__sent;
		const before = sent.length;
		window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
		return sent.slice(before).map(({ url, method, keepalive }) => ({
			annotations: url.includes(`/api/annotations/`),
			method,
			keepalive,
		}));
	});
	expect(sentAtOnce).toEqual([{ annotations: true, method: 'POST', keepalive: true }]);
	expect((await landed).status()).toBe(200);
	await page.reload();
	await expect(
		page.getByTestId('annotation-list').getByRole('button', { name: /^figure/ }),
	).toHaveCount(2);
});

test('the class picker open on a box drawn after a removal classes that box once an autosave has read the rows again', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const list = page.getByTestId('annotation-list');
	await clickImage(page, FIGURE);
	await page.keyboard.press('Delete');
	await page.keyboard.press('b');
	const a = await onScreen(page, { x: 100, y: 20 });
	const b = await onScreen(page, { x: 140, y: 60 });
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y, { steps: 4 });
	await page.mouse.up();
	await expect(page.getByTestId('class-picker')).toBeVisible();
	const first = saved(page);
	await autosave(page);
	await first;
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	await page.keyboard.press('1');
	await expect(list.getByRole('button', { name: /^figure/ })).toHaveCount(1);
	await expect(list.getByRole('button', { name: /^caption/ })).toHaveCount(1);
});

test('a canvas told of another person’s save while it held an edit reads the work again once the edit is undone, and autosaves again', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await openItem(page);
	const saveState = page.getByTestId('canvas-save');
	const list = page.getByTestId('annotation-list');
	await clickImage(page, FIGURE);
	await page.keyboard.press('2');
	await autosave(page);
	await expect(saveState).toHaveText('Saved');
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	await elsewhere(page, who, 'relabel-seal');
	await expect(saveState).toContainText('paused');

	await page.keyboard.press('Escape');
	await focusCanvas(page);
	await page.keyboard.press('Control+z');
	await page.keyboard.press('Escape');
	await expect(list).toContainText('seal');
	await expect(saveState.filter({ hasText: 'paused' })).toHaveCount(0);
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	await autosave(page);
	await expect(saveState).toHaveText('Saved');
});

test('a save whose answer is lost though it landed, then undone, reads the work again and autosaves again', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_FAILED',
		/\/api\/annotator\/api\/annotations\//,
		'the test loses the save’s answer',
	);
	consoleGuard.allowRefusal('ERR_FAILED', /\/live/, 'the test keeps the live updates away');
	await as(context, 'Annotator');
	// No live update tells the canvas of its own save landing: it knows only that it got no answer.
	await page.route('**/api/annotator/projects/pages/live*', (route) => route.abort('failed'));
	await openItem(page);
	const saveState = page.getByTestId('canvas-save');
	const list = page.getByTestId('annotation-list');
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() !== 'POST') return route.continue();
		await route.fetch();
		await route.abort('failed');
	});
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	await autosave(page);
	// Said in words at the foot of the page, as an error: paused, and why.
	await expect(saveState).toHaveText(/Autosave paused: \S/);
	await expect(saveState).toHaveAttribute('data-tone', 'error');
	await page.unroute(`**/api/annotations/${UNIT}?*`);

	await page.keyboard.press('Escape');
	await focusCanvas(page);
	await page.keyboard.press('Control+z');
	await page.keyboard.press('Escape');
	// The save landed: the work read again holds it.
	await expect(list.getByRole('button', { name: /^figure/ })).toHaveCount(2);
	await expect(saveState.filter({ hasText: 'paused' })).toHaveCount(0);
	await clickImage(page, CAPTION);
	await page.keyboard.press('2');
	await autosave(page);
	await expect(saveState).toHaveText('Saved');
});

/** The canvas's words while a save landed and the rows could not be read again after it. */
const UNREAD_SAID =
	'Saved, but the item could not be read again: it takes no edits until it is. Come back to this window to read it again.';

/** Answer every read of the item's rows after a save with no answer at all, until what is answered is called: the
 *  reads after it go through to the annotator. */
async function loseTheReadsAfterTheSave(page: Page): Promise<() => void> {
	let posted = false;
	let losing = true;
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() === 'POST') posted = true;
		else if (posted && losing) return route.abort('failed');
		await route.continue();
	});
	return () => {
		losing = false;
	};
}

test('a save that lands while the read after it gets no answer is said to be saved, not to have failed', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_FAILED',
		/\/api\/annotator\/api\/annotations\//,
		'the test loses the read after the save',
	);
	await as(context, 'Annotator');
	await openItem(page);
	await loseTheReadsAfterTheSave(page);
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-notice')).toHaveText(UNREAD_SAID);
	await page.unroute(`**/api/annotations/${UNIT}?*`);
	await page.reload();
	await expect(
		page.getByTestId('annotation-list').getByRole('button', { name: /^figure/ }),
	).toHaveCount(2);
});

test('letting the item go while the rows after a save are unread reads them, saves the edit made while that save was in flight, then lets it go', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_FAILED',
		/\/api\/annotator\/api\/annotations\//,
		'the test loses the read after the save',
	);
	await as(context, 'Annotator');
	await openItem(page);
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	let posted = false;
	let losing = true;
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() === 'POST' && !posted) {
			posted = true;
			await held;
		} else if (route.request().method() === 'GET' && posted && losing) {
			return route.abort('failed');
		}
		await route.continue();
	});
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	const first = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await first;
	// While the save is held at the door, the figure is relabelled: an edit the save does not carry.
	await clickImage(page, FIGURE);
	await page.keyboard.press('2');
	release();
	await expect(page.getByTestId('canvas-notice')).toHaveText(UNREAD_SAID);

	const order: string[] = [];
	page.on('request', (req) => {
		if (req.url().includes(`/api/annotations/${UNIT}?`)) order.push(`${req.method()} annotations`);
		else if (req.method() === 'POST' && req.url().includes('/tasks/pages-t1/'))
			order.push('transition');
	});
	losing = false;
	const second = saved(page);
	await page.getByTestId('task-release').click();
	expect(((await second).postDataJSON() as SaveBody).edits).toMatchObject([
		{ id: 'fig-1', label: 'caption' },
	]);
	await expect.poll(() => order.includes('transition')).toBe(true);
	// The rows read first, then the edit saved on them, then the release.
	expect(order.slice(0, 2)).toEqual(['GET annotations', 'POST annotations']);
	expect(order.indexOf('POST annotations')).toBeLessThan(order.indexOf('transition'));
});

test('coming back to a window whose rows a save could not read reads them once, however many ways it is told', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_FAILED',
		/\/api\/annotator\/api\/annotations\//,
		'the test loses the read after the save',
	);
	consoleGuard.allowRefusal('ERR_FAILED', /\/live/, 'the test keeps the live updates away');
	await as(context, 'Annotator');
	// No live update tells the canvas of its own save: a read it starts on one would race the test's answering, and
	// coming back to the window would join that read instead of starting the one counted here.
	await page.route('**/api/annotator/projects/pages/live*', (route) => route.abort('failed'));
	await openItem(page);
	const answer = await loseTheReadsAfterTheSave(page);
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-notice')).toHaveText(UNREAD_SAID);

	answer();
	const reads = calls(page, `/api/annotations/${UNIT}?`);
	await page.evaluate(() => {
		window.dispatchEvent(new FocusEvent('focus'));
		Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
		document.dispatchEvent(new Event('visibilitychange'));
		window.dispatchEvent(new FocusEvent('focus'));
	});
	await expect(page.getByTestId('canvas-notice')).toHaveText('This item was read again.');
	expect(reads.filter((req) => req.method() === 'GET')).toHaveLength(1);
});

test('a relation another person drew while this canvas saved is kept by its next save, beside the one drawn here', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await openItem(page);
	await moveCaption(page, -6, -6);
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	let posted = false;
	let told = false;
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() === 'POST' && !posted) {
			posted = true;
			await held;
		} else if (route.request().method() === 'GET' && posted && !told) {
			// Another person's save lands after this one and before its rows are read: it draws a relation.
			told = true;
			await elsewhere(page, who, 'link-caption', false);
		}
		await route.continue();
	});
	const first = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await first;
	await relateFigureToCaption(page);
	release();
	await expect(page.getByTestId('canvas-save')).toContainText('Unsaved');
	await page.unroute(`**/api/annotations/${UNIT}?*`);
	const second = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await second).postDataJSON() as { links?: { from_shape: string }[] };
	expect(body.links?.map((l) => l.from_shape).toSorted()).toEqual(['cap-1', 'fig-1']);
});

test('an undo of a box drawn and saved, which another person has since relabelled, is refused and leaves their box', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await openItem(page);
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await autosave(page);
	await expect(saveState).toHaveText('Saved');
	await elsewhere(page, who, 'relabel-seal');
	await expect(page.getByTestId('canvas-notice')).toHaveText(
		'This item was changed elsewhere: its work was read again.',
	);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Control+z');
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('canvas-notice')).toHaveText(UNDO_CHANGED);
	await expect(shapes).toContainText('3 annotations');
	expect(await autosaveNow(page)).toBe(0);
});

test('a shape with times on an item that declares no time base, removed, saved and brought back, is sent without them and taken', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const rows: Row[] = [
		shape({
			id: 'timed',
			shape_type: 'bbox',
			x: 20,
			y: 20,
			width: 40,
			height: 40,
			label: 'figure',
			time_start: 3,
			time_end: 9,
		}),
	];
	await openHolding(page, () => rows);
	const shapes = page.getByTestId('annotate-count');
	await clickImage(page, { x: 40, y: 40 });
	await page.keyboard.press('Delete');
	await expect(shapes).toContainText('0 annotations');
	// The removal saved, and the rows read after it, as what changed since the revision held, or whole: none.
	let removed = false;
	await page.route(`**/api/annotator/api/annotations/${UNIT}?*`, async (route) => {
		const req = route.request();
		if (req.method() === 'GET') {
			if (!removed || req.url().includes('/versions')) return route.fallback();
			const since = new URL(req.url()).searchParams.has('since');
			return route.fulfill({
				body: Buffer.from(ipc([], [], since ? { deleted: JSON.stringify(['timed']) } : {})),
				headers: {
					'content-type': 'application/vnd.apache.arrow.stream',
					'x-annotations-version': '2',
				},
			});
		}
		const body = req.postDataJSON() as { inserts: Record<string, unknown>[] };
		// The annotator's own refusal of a time on an item whose dataset declares none (`annotator.item_time`).
		if (body.inserts.some((row) => row['time_start'] != null))
			return route.fulfill({
				status: 422,
				json: { type: 'about:blank#undeclared-time-base', detail: 'undeclared' },
			});
		removed = true;
		return route.fulfill({ json: { saved: 1, version: body.inserts.length > 0 ? 3 : 2 } });
	});
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	const back = saved(page);
	await page.keyboard.press('Control+z');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await back).postDataJSON() as { inserts: Record<string, unknown>[] };
	expect(body.inserts.map((row) => [row['id'], row['time_start'], row['time_end']])).toEqual([
		['timed', null, null],
	]);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
});

test('an undo that would put more shapes in one save than a save takes is refused and said, and the canvas keeps working', async ({
	page,
	context,
}) => {
	test.slow();
	await as(context, 'Annotator');
	const proposals: Row[] = Array.from({ length: 5001 }, (_, i) =>
		shape({
			id: `p${i}`,
			shape_type: 'bbox',
			x: (i % 70) * 2,
			y: Math.floor(i / 70) * 2,
			width: 2,
			height: 2,
			label: 'figure',
			status: 'prediction',
			source: 'model:stand-in-detector',
			model_version: '1',
			confidence: 0.5,
		}),
	);
	await openHolding(page, () => proposals);
	const shapes = page.getByTestId('annotate-count');
	const saveState = page.getByTestId('canvas-save');
	await expect(shapes).toContainText('5,001 annotations');
	// Their removal saved, as the proposals' own door would (the annotator takes it in one revision), and the rows read
	// after it, as what changed since the revision held, or whole: none.
	let removed = false;
	await page.route(`**/api/annotator/api/annotations/${UNIT}?*`, async (route) => {
		const req = route.request();
		if (req.method() === 'POST') {
			removed = true;
			return route.fulfill({ json: { saved: proposals.length, version: 2 } });
		}
		if (!removed || req.url().includes('/versions')) return route.fallback();
		const since = new URL(req.url()).searchParams.has('since');
		const body = ipc([], [], since ? { deleted: JSON.stringify(proposals.map((r) => r.id)) } : {});
		await route.fulfill({
			body: Buffer.from(body),
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '2',
			},
		});
	});
	await page.getByTestId('remove-all-proposals').click();
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	// The save settled, its rows read again: an undo now is of a removal the item holds.
	await expect(shapes).toHaveText('0 annotations');
	await expect(saveState).toHaveText('Saved');

	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('canvas-notice')).toHaveText(
		'Not undone: it would put 5,001 shapes in one save, and a save takes at most 5,000. It was left as it is.',
	);
	await expect(shapes).toContainText('0 annotations');
	await expect(saveState.filter({ hasText: 'Unsaved' })).toHaveCount(0);
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await expect(shapes).toHaveText('1 annotation');
});

test('removing or keeping every proposal, and undoing and redoing either, builds the list of rows a few times, not once a proposal', async ({
	page,
	context,
}) => {
	test.slow();
	await as(context, 'Annotator');
	const proposals: Row[] = Array.from({ length: 3000 }, (_, i) =>
		shape({
			id: `p${i}`,
			shape_type: 'bbox',
			x: (i % 70) * 2,
			y: Math.floor(i / 70) * 2,
			width: 2,
			height: 2,
			label: 'figure',
			status: 'prediction',
			source: 'model:stand-in-detector',
			model_version: '1',
			confidence: 0.5,
		}),
	);
	await openHolding(page, () => proposals);
	const shapes = page.getByTestId('annotate-count');
	await expect(shapes).toContainText('3,000 annotations');
	const keepAll = page.getByTestId('keep-all-proposals');
	// How many times the canvas built its panels' list of rows (`#lib/rows-listed.ts`).
	const listed = () =>
		page.evaluate(() =>
			(globalThis as unknown as { __workbenchRowsListed: () => number }).__workbenchRowsListed(),
		);
	/** How many times the list is built from before `act` until what it did is shown. */
	const builds = async (act: () => Promise<void>, shown: () => Promise<void>) => {
		const before = await listed();
		await act();
		await shown();
		return (await listed()) - before;
	};
	// The panels that read the list each read it once per change: a few builds an action, however many shapes it is over.
	const BUILDS = 3;
	const removed = () => expect(shapes).toHaveText('0 annotations');
	const back = () => expect(shapes).toHaveText('3,000 annotations');
	const press = (key: string) => () => page.keyboard.press(key);

	expect(
		await builds(() => page.getByTestId('remove-all-proposals').click(), removed),
	).toBeLessThanOrEqual(BUILDS);
	expect(await builds(press('Control+z'), back)).toBeLessThanOrEqual(BUILDS);
	expect(await builds(press('Control+y'), removed)).toBeLessThanOrEqual(BUILDS);
	expect(await builds(press('Control+z'), back)).toBeLessThanOrEqual(BUILDS);
	expect(
		await builds(
			() => keepAll.click(),
			() => expect(keepAll).toHaveCount(0),
		),
	).toBeLessThanOrEqual(BUILDS);
	expect(await builds(press('Control+z'), () => expect(keepAll).toBeVisible())).toBeLessThanOrEqual(
		BUILDS,
	);
	expect(
		await builds(press('Control+y'), () => expect(keepAll).toHaveCount(0)),
	).toBeLessThanOrEqual(BUILDS);
});

test('a manual save that fails, with an edit made while it was in flight, is tried again by the autosave', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(503, /\/api\/annotator\/api\/annotations\//, 'the test fails the save');
	await as(context, 'Annotator');
	await openItem(page);
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(`**/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() !== 'POST') return route.continue();
		await held;
		await route.fulfill({
			status: 503,
			json: { detail: 'the annotator could not write the task’s work' },
		});
	});
	await clickImage(page, CAPTION);
	await page.keyboard.press('1');
	const first = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await first;
	// An edit while the save is in flight, which arms no autosave while it is.
	await clickImage(page, FIGURE);
	await page.keyboard.press('2');
	release();
	await expect(page.getByTestId('canvas-save')).toContainText('Not saved:');
	await page.unroute(`**/api/annotations/${UNIT}?*`);
	const again = saved(page);
	await autosave(page);
	expect(
		((await again).postDataJSON() as SaveBody).edits.toSorted((a, b) => a.id.localeCompare(b.id)),
	).toMatchObject([
		{ id: 'cap-1', label: 'figure' },
		{ id: 'fig-1', label: 'caption' },
	]);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
});

test('the class picker shows each class’s own key beside it, and keeps it with a query typed, on a task whose ontology names classes and on one whose classes are the labels on its item', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await pickerKeys(page, 'caption');
	// The same task read with an ontology naming no class: the picker offers the item's own labels.
	let read = 0;
	await page.route(/\/api\/annotator\/tasks\/pages-t1$/, async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		const json = (await (await route.fetch()).json()) as { ontology: { classes: unknown[] } };
		read += 1;
		await route.fulfill({ json: { ...json, ontology: { ...json.ontology, classes: [] } } });
	});
	await page.reload();
	await ready(page);
	expect(read).toBeGreaterThan(0);
	await pickerKeys(page, 'figure');
});

/** Draw a box and read the open picker's keys: each class's place, 1 to 9; then, with `typed` typed, the one class
 *  shown keeps its place in the whole list. */
async function pickerKeys(page: Page, typed: string): Promise<void> {
	await page.keyboard.press('b');
	const a = await onScreen(page, { x: 20, y: 20 });
	const b = await onScreen(page, { x: 50, y: 50 });
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y, { steps: 4 });
	await page.mouse.up();
	const picker = page.getByTestId('class-picker');
	await expect(picker).toBeVisible();
	const options = picker.getByRole('option');
	const keys = options.locator('kbd');
	const names = await options.evaluateAll((all) =>
		all.map((li) => li.querySelector('.truncate')?.textContent?.trim() ?? ''),
	);
	expect(names.length).toBeGreaterThan(1);
	await expect(keys).toHaveText(names.slice(0, 9).map((_, i) => String(i + 1)));
	await page.keyboard.type(typed);
	await expect(options).toHaveCount(1);
	await expect(keys).toHaveText([String(names.indexOf(typed) + 1)]);
	await page.keyboard.press('Escape');
}

test('a layer with no colour of its own shows a swatch of the colour its shapes are drawn in', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	// A class the task's ontology does not name, so its layer has no colour of its own.
	await openHolding(page, () => [
		shape({ id: 'b', shape_type: 'bbox', x: 40, y: 40, width: 60, height: 60, label: 'stamp' }),
	]);
	await fitted(page);
	await stageAlone(page);
	// At 8 CSS pixels a unit the outline is 2 pixels wide, each its own colour, at its alpha, between the greys of its
	// casing.
	const view = { zoom: 8, panX: -200, panY: -200 };
	const at = await stageView(page, view);
	await page.getByRole('button', { name: 'Colour of layer stamp' }).click();
	const swatch = await page.getByRole('textbox', { name: 'Hex' }).inputValue();
	await page.keyboard.press('Escape');
	const want = [1, 3, 5].map((k) => parseInt(swatch.slice(k, k + 2), 16));
	const x = Math.round(at.x) + Math.floor(view.panX + 40 * view.zoom);
	const y = Math.round(at.y) + Math.floor(view.panY + 70 * view.zoom);
	await page.mouse.move(0, 0);
	// The outline's colour over white at its alpha (`AnnotationLayer`'s 0.8).
	const drawnAt = async () => {
		const row = await pixelsIn(page, { x: x - 3, y, width: 7, height: 1 });
		const colourful = (c: number[]): number => Math.max(...c) - Math.min(...c);
		return row.reduce((a, b) => (colourful(b) > colourful(a) ? b : a));
	};
	await expect.poll(async () => 255 - Math.min(...(await drawnAt()))).toBeGreaterThan(60);
	const drawn = await drawnAt();
	const seen = drawn.map((c) => (c - 0.2 * 255) / 0.8);
	expect(seen.map((c, i) => Math.abs(c - want[i]!) <= 12)).toEqual([true, true, true]);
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
	await other.goto('/projects/pages/tasks/pages-t1');
	await ready(other);
	await expect(other.getByTestId('annotate-count')).toContainText('2 annotations');
	await openItem(page);
	const list = page.getByTestId('annotation-list').getByRole('button');
	const save = page.getByRole('button', { name: 'Save', exact: true });

	// The annotator's save is read by the reviewer's canvas, which nobody reloads.
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await save.click();
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	await expect(other.getByTestId('annotate-count')).toContainText('3 annotations');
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
	await expect(other.getByTestId('annotate-count')).toContainText('2 annotations');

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
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	await expect(other.getByTestId('annotate-count')).toContainText('3 annotations');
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
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	await expect(list).toHaveCount(4);
});

test('a burst of changes asks once for the items of the walk it names; an item that cannot be read again keeps its canvas and unsaved edits; and one that stops taking edits keeps them on screen and says they cannot be saved', async ({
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
	const isWalk = (url: string): boolean => url.includes('/api/annotator/projects/pages/tasks?');
	/** The items each read of the walk named; none: the whole walk. */
	const walks: string[][] = [];
	page.on('request', (req) => {
		if (req.method() === 'GET' && isWalk(req.url()))
			walks.push(new URL(req.url()).searchParams.getAll('task').toSorted());
	});

	// A bulk action elsewhere tells one change per item, at once: both are asked for once, and the walk is not read again.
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
	expect(walks).toEqual([['pages-t1', 'pages-t2']]);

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
	await expect(page).toHaveURL(/\/tasks\/pages-t1$/);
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
	await expect(page).toHaveURL(/\/tasks\/pages-t1$/);

	await fault(page, who, `/api/annotations/${UNIT}`, 'clear');
	const save = saved(page);
	await next.click();
	await save;
	await expect(page).toHaveURL(/\/tasks\/pages-t2$/);
	await page.goBack();
	await expect(page.getByTestId('annotate-count')).toContainText('3 annotations');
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
	await dropProvenance(page);

	await fault(page, who, `/api/annotations/${UNIT}`, 'fail');
	await page.getByTestId('task-submit').click();
	await expect(page.getByTestId('task-failure')).toContainText('Not submitted:');
	await expect(page.getByTestId('canvas-save')).toContainText('Not saved:');

	await fault(page, who, `/api/annotations/${UNIT}`, 'clear');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	await expect(page.getByTestId('task-failure')).toHaveCount(0);
});

test('a save the person asked for that fails is said in the status bar, as an error, through later edits and notices, until a save lands', async ({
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
	const saveState = page.getByTestId('canvas-save');
	const notice = page.getByTestId('canvas-notice');
	await drawBox(page, { x: 100, y: 20 }, { x: 140, y: 60 });
	await fault(page, who, `/api/annotations/${UNIT}`, 'fail');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(saveState).toHaveText('Not saved: the annotator could not read the task’s work');
	await expect(saveState).toHaveAttribute('data-tone', 'error');
	// Said once: the state holds the reason, and no notice repeats it.
	await expect(notice.filter({ hasText: 'the annotator could not read' })).toHaveCount(0);

	// An edit and the notice it brings take nothing from it: nothing was saved yet, and no autosave is promised.
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.first()
		.click();
	await page.keyboard.press('2');
	await expect(notice).toContainText('Labeled');
	await expect(saveState).toHaveText('Not saved: the annotator could not read the task’s work');
	await expect(saveState).toHaveAttribute('data-tone', 'error');

	await fault(page, who, `/api/annotations/${UNIT}`, 'clear');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(saveState).toHaveText('Saved');
	await expect(saveState).toHaveAttribute('data-tone', 'quiet');
});

test('the status bar reads out a save that stopped and the save that lands after it, and never each autosave', async ({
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
	const saveState = page.getByTestId('canvas-save');
	// Every text the bar's read-out takes, in order, as a screen reader would hear it.
	await page.evaluate(() => {
		const heard: string[] = [];
		(globalThis as unknown as { __heard: string[] }).__heard = heard;
		let last = '';
		new MutationObserver(() => {
			const now = document.querySelector('[data-testid="canvas-announce"]')?.textContent ?? '';
			if (now !== last && now !== '') heard.push(now);
			last = now;
		}).observe(document.body, { subtree: true, childList: true, characterData: true });
	});
	const heard = (): Promise<string[]> =>
		page.evaluate(() => [...(globalThis as unknown as { __heard: string[] }).__heard]);

	for (const digit of ['2', '1', '2']) {
		await clickImage(page, FIGURE);
		await page.keyboard.press(digit);
		await expect(saveState).toContainText('Unsaved');
		await autosave(page);
		await expect(saveState).toHaveText('Saved');
	}
	expect(await heard()).toEqual([]);

	await fault(page, who, `/api/annotations/${UNIT}`, 'fail');
	await clickImage(page, FIGURE);
	await page.keyboard.press('1');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect.poll(heard).toEqual(['Not saved: the annotator could not read the task’s work']);

	await fault(page, who, `/api/annotations/${UNIT}`, 'clear');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect
		.poll(heard)
		.toEqual(['Not saved: the annotator could not read the task’s work', 'Saved']);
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
	await expect(page.getByTestId('canvas-save')).toContainText('Not saved: your session ended');
	await fault(page, who, `/api/annotations/${UNIT}`, 'clear');
	await page.getByTestId('session-prompt').getByRole('button', { name: 'Sign in again' }).click();

	await expect(page).toHaveURL(/\/tasks\/pages-t1$/);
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

	await page.goto('/projects/pages/tasks/pages-t1');
	await expect(page.getByTestId('task-signin')).toBeVisible();
	await page.getByTestId('session-prompt').getByRole('button', { name: 'Sign in again' }).click();

	await expect(page.getByTestId('session-failed')).toContainText(
		'You signed in again, and the annotator still refuses your sign-in.',
	);
	await expect(page.getByTestId('session-prompt')).toHaveCount(0);
	await expect(page).toHaveURL(/\/tasks\/pages-t1$/);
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

/** The bar's Display popover, opened. */
async function openDisplay(page: Page): Promise<Locator> {
	await page.getByRole('button', { name: 'Display', exact: true }).click();
	const display = page.getByRole('dialog', { name: 'Display', exact: true });
	await expect(display).toBeVisible();
	return display;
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
	// The element over the picture takes the pointer and shows its cursor.
	const canvas = page.getByTestId('image-stage-pointer');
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
		await expect(page.getByTestId('detail-name')).toContainText('Line');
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
		await expect(page.getByTestId('detail-name')).toContainText('Point');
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
		await expect(page.getByTestId('detail-name')).toContainText('Rectangle');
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
		await expect(page.getByTestId('detail-name')).toContainText('Polygon');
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

/** The edges of what the page drew inside `clip` (CSS pixels, at a pixel ratio of 1) that `before` did not show: the
 *  first and last column and row that changed, each a whole pixel, as the suite draws them. */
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
				return [first, last + 1] as const;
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
async function holding(
	page: Page,
	held: () => Row[],
	links: Parameters<typeof ipc>[1] = [],
): Promise<void> {
	let version = 1;
	await page.route(`**/api/annotator/api/annotations/${UNIT}?*`, async (route) => {
		// A save is answered here too: the annotator's stand-in holds none of these shapes and would refuse it, which a
		// test ending on what was sent meets or not by how soon the answer lands.
		if (route.request().method() === 'POST')
			return route.fulfill({ json: { saved: 1, version: ++version } });
		if (route.request().method() !== 'GET') return route.fallback();
		await route.fulfill({
			body: Buffer.from(ipc(held(), links)),
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': String(version),
			},
		});
	});
}

/** `held` on the item, and it opened. */
async function openHolding(
	page: Page,
	held: () => Row[],
	links: Parameters<typeof ipc>[1] = [],
): Promise<void> {
	await holding(page, held, links);
	await openItem(page);
}

test('a list row says its status once, in words a screen reader reads, carries no empty secondary line, and a press on the one row chosen lets it go', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openHolding(page, () => [
		shape({ id: 'a', shape_type: 'bbox', x: 10, y: 10, width: 40, height: 40, label: 'caption' }),
		shape({
			id: 'b',
			shape_type: 'bbox',
			x: 80,
			y: 10,
			width: 40,
			height: 40,
			label: 'figure',
			status: 'rejected',
		}),
	]);
	const list = page.getByTestId('annotation-list');
	const kept = list.getByRole('button', { name: /^caption/ });
	const rejected = list.getByRole('button', { name: /^figure/ });
	// The status is a word in the row's name: "kept" from the mark's hidden word, and "rejected" once, from the chip
	// that says it is not published, the mark beside it saying nothing.
	await expect(kept).toHaveAccessibleName(/\bkept\b/);
	await expect(rejected).toHaveAccessibleName(/rejected · not published/);
	await expect(rejected).not.toHaveAccessibleName(/rejected[\s\S]*rejected/);
	await expect(rejected.getByTestId('not-published')).toHaveText('rejected · not published');
	// A row with nothing more to say than its name has no secondary line.
	await expect(kept.locator('[data-slot="list-row-description"]')).toHaveCount(0);

	// Chosen with Ctrl, it is pressed; pressed again with no key, as the one row chosen, it is let go.
	await kept.click({ modifiers: ['ControlOrMeta'] });
	await expect(kept).toHaveAttribute('aria-pressed', 'true');
	await kept.click();
	await expect(kept).toHaveAttribute('aria-pressed', 'false');
	await expect(rejected).toHaveAttribute('aria-pressed', 'false');
});

test('the pointer over a box and a click on it reach 5 pixels past its outline on every side, and no further', async ({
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
	// The box's chip, above it, is not its outline.
	await page.getByTestId('name-chips').evaluate((el) => ((el as HTMLElement).style.opacity = '0'));
	const drawn = await drawnEdges(page, clip, bare);
	const middle = { x: (drawn.left + drawn.right) / 2, y: (drawn.top + drawn.bottom) / 2 };
	// The element over the picture takes the pointer and shows its cursor.
	const canvas = page.getByTestId('image-stage-pointer');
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
	// their geometry puts them). What is drawn ends with the outline's casing, a pixel past the outline.
	const points: Record<string, [number, number][]> = {
		left: [
			[drawn.left - 3, middle.y],
			[drawn.left - 5, middle.y],
		],
		right: [
			[drawn.right + 3, middle.y],
			[drawn.right + 5, middle.y],
		],
		top: [
			[middle.x, drawn.top - 3],
			[middle.x, drawn.top - 5],
		],
		bottom: [
			[middle.x, drawn.bottom + 3],
			[middle.x, drawn.bottom + 5],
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
	await page.keyboard.press('Control+y');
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
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	// Reopened, the task shows its link, read back with its rows.
	await page.reload();
	await expect(page.getByTestId('annotate-count')).toContainText('2 annotations');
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

test('with edit mode off no key, button or model’s answer changes the item, what was edited before can still be saved, and with it on again the same key labels', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	const list = page.getByTestId('annotation-list');
	const detail = page.getByTestId('annotation-detail');
	const notice = page.getByTestId('canvas-notice');
	const editMode = page.getByRole('button', { name: 'Edit mode' });
	const letter = page.getByTestId('classify-letter');
	const save = page.getByRole('button', { name: 'Save', exact: true });
	const chosen = async (name: RegExp): Promise<void> => {
		await list.getByRole('button', { name }).click();
		await expect(detail).toBeVisible();
	};
	await letter.click();
	await expect(list.getByRole('button')).toHaveCount(3);
	const held = await list.getByRole('button').allInnerTexts();

	// A model asked while the item takes edits, answering once it no longer does.
	let answer = (): void => {};
	const answered = new Promise<void>((resolve) => (answer = resolve));
	await page.route('**/api/annotator/api/assist/**', async (route) => {
		if (route.request().method() === 'POST') await answered;
		await route.fallback();
	});
	const panel = await openAssist(page);
	await panel.getByTestId('assist-prompt').fill('stamp');
	await modelRow(panel, 'stand-in-detector').getByRole('button', { name: 'Find' }).click();
	await expect(page.getByTestId('assist-asking')).toBeVisible();
	await editMode.click();
	answer();
	await expect(notice).toHaveText('The answer was not added: the canvas is in view mode');

	for (const off of [letter, page.getByTestId('assist-open')]) {
		await expect(off).toBeDisabled();
		await expect(off).toHaveAttribute('title', 'The canvas is in view mode');
	}
	await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();
	await expect(page.getByTestId('keep-all-proposals')).toHaveCount(0);
	await expect(save).toBeEnabled();
	await chosen(/^caption/);
	await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
	await expect(detail.getByTestId('class-chips').getByRole('button').first()).toBeDisabled();
	await expect(detail.getByRole('button', { name: 'Keep' })).toHaveCount(0);
	for (const key of ['1', 'a', 'Delete', 'p', 'Alt+a', 'Alt+r', 'Control+z'])
		await page.keyboard.press(key);
	await page.keyboard.press('Escape');
	expect(await list.getByRole('button').allInnerTexts()).toEqual(held);

	await editMode.click();
	await chosen(/^caption/);
	await page.keyboard.press('1');
	await expect(notice).toHaveText('Labeled “figure”');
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
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	// Of another class now, the row lets go of what that class does not declare.
	const relabelled = saved(page);
	await detail
		.getByTestId('class-chips')
		.getByRole('button', { name: /caption/ })
		.click();
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const { edits } = (await relabelled).postDataJSON() as typeof body;
	expect(edits).toEqual([
		{
			id: 'fig-1',
			label: 'caption',
			metadata: '{}',
		},
	]);
});

test('a value the task’s classes refuse is named beside its shape before the submit, which waits until it is right', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.route(/\/api\/annotator\/tasks\/pages-t1$/, async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		const json = (await (await route.fetch()).json()) as {
			ontology: { classes: { name: string; attributes: unknown[] }[] };
		};
		const order = { name: 'order', type: 'int', choices: [], required: false };
		for (const c of json.ontology.classes) if (c.name === 'figure') c.attributes = [order];
		await route.fulfill({ json });
	});
	await openItem(page);
	await page.getByTestId('keep-all-proposals').click();
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	// What the class does not declare is refused too, and is the person's to remove.
	await expect(page.getByTestId('submit-check')).toContainText(
		/“provenance” is no attribute of figure/,
	);
	await page.getByRole('button', { name: 'Remove provenance' }).click();
	await page.getByRole('button', { name: 'Remove damaged' }).click();
	await expect(page.getByTestId('submit-check')).toHaveText('Every region has a class.');
	const order = page.getByTestId('attr-order');
	const submit = page.getByTestId('task-panel').getByRole('button', { name: /^Submit/ });
	await order.fill('1e5');
	await expect(page.getByTestId('submit-check')).toContainText(
		/#\d+: “order” must be a whole number/,
	);
	await expect(submit).toBeDisabled();
	await order.fill('5');
	await expect(page.getByTestId('submit-check')).toHaveText('Every region has a class.');
	await expect(submit).toBeEnabled();
});

test('on a task whose classes are all polygons the brush commits a traced polygon, and offers no mask, which no class could take', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.route(/\/api\/annotator\/tasks\/pages-t1$/, async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		const json = (await (await route.fetch()).json()) as {
			ontology: { classes: { tools: string[] }[] };
		};
		const classes = [
			{ name: 'seal', tools: ['polygon'], required: false, transcribe: false, attributes: [] },
			{ name: 'stamp', tools: ['polygon'], required: false, transcribe: false, attributes: [] },
		];
		await route.fulfill({ json: { ...json, ontology: { ...json.ontology, classes } } });
	});
	await openItem(page);
	await page.keyboard.press('u');
	const output = page.getByTestId('brush-output');
	await expect(output).toHaveText(/poly/i);
	await expect(output).toBeDisabled();
	await expect(output).toHaveAttribute('title', /no class of this task takes a mask/);
	const from = await onScreen(page, { x: 20, y: 70 });
	const to = await onScreen(page, { x: 70, y: 70 });
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 6 });
	await page.mouse.up();
	await page.keyboard.press('Enter');
	// The polygon takes a class: the picker offers the task's polygon classes.
	await expect(page.getByTestId('class-picker').getByRole('option')).toHaveText([/seal/, /stamp/]);
	await page.getByTestId('class-picker').getByRole('option').first().click();
	const save = saved(page);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as SaveBody;
	expect(body.inserts.map((r) => [r.shape_type, r.label])).toEqual([['polygon', 'seal']]);
});

test('the brush paints a mask drawn on the stage, gone at an undo and back at a redo, saved as run lengths and drawn again after a reload, offers its size and output, and the image adjustments reset to neutral', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await expect(page.getByTestId('brush-controls')).toHaveCount(0);
	const painted = { x: 25, y: 115, width: 40, height: 20 };
	// The stage's own frame, without the name chips.
	await stageAlone(page);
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
	// Read unselected, with the select tool's Escape: a selected mask is drawn in the highlight colour.
	await page.keyboard.press('v');
	await page.keyboard.press('Escape');
	const inked = await settledPixels(page, painted);
	expect(Buffer.compare(inked, before)).not.toBe(0);
	// Its class is an edit of its own: two undos take the stroke back off, and two redos put it back with its class.
	await page.keyboard.press('Control+z');
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('annotate-count')).toContainText('2 annotations');
	expect(Buffer.compare(await settledPixels(page, painted), before)).toBe(0);
	await page.keyboard.press('Control+y');
	await page.keyboard.press('Control+y');
	await expect(page.getByTestId('annotate-count')).toContainText('3 annotations');
	await page.keyboard.press('Escape');
	expect(Buffer.compare(await settledPixels(page, painted), inked)).toBe(0);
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
	await stageAlone(page);
	expect(Buffer.compare(await settledPixels(page, painted), before)).not.toBe(0);

	await page.keyboard.press('u');
	const output = page.getByTestId('brush-output');
	await expect(output).toHaveText(/mask/i);
	await output.click();
	await expect(output).toHaveText(/poly/i);

	const panel = await openDisplay(page);
	await expect(panel.getByText('1.00')).toHaveCount(3);
	const reset = panel.getByRole('button', { name: 'Reset picture' });
	await expect(reset).toBeDisabled();
	await panel.getByRole('slider', { name: 'Brightness' }).focus();
	await page.keyboard.press('ArrowRight');
	await expect(reset).toBeEnabled();
	await reset.click();
	await expect(panel.getByText('1.00')).toHaveCount(3);
});

/** The edges of the masks a save inserts, in image units, each within a unit and a half of the edges given: a pointer's
 *  page pixel is a fraction of an image unit off the point it was aimed at, and the crop rounds outwards. */
function masksNear(
	body: SaveBody,
	edges: { left: number; top: number; right: number; bottom: number }[],
): void {
	const masks = body.inserts
		.filter((r) => r.shape_type === 'mask')
		.map((r) => {
			const [x, y, w, h] = [r.x, r.y, r.width, r.height].map(Number) as [
				number,
				number,
				number,
				number,
			];
			return [x, y, x + w, y + h];
		});
	const near = (got: number[], want: (typeof edges)[number]) =>
		[want.left, want.top, want.right, want.bottom].every((v, i) => Math.abs(got[i]! - v) <= 1.5);
	expect(masks.length, JSON.stringify(masks)).toBe(edges.length);
	for (const want of edges)
		expect(
			masks.some((got) => near(got, want)),
			JSON.stringify(masks),
		).toBe(true);
}

test('a double-click on the stage selects no text, so the brush stroke after it is painted where the pointer went', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openHolding(page, () => []);
	await fitted(page);
	const view = { zoom: 2, panX: 0, panY: 0 };
	const at = await stageView(page, view);
	const point = (x: number, y: number) => ({ x: at.x + x * view.zoom, y: at.y + y * view.zoom });
	// A double-click on the bare picture. A selectable stage selects text there ('Range', anchored in its pointer
	// surface): a press inside it starts the browser's drag of it, which takes the pointer from the stroke.
	const b = point(50, 140);
	await page.mouse.dblclick(b.x, b.y);
	expect(await page.evaluate(() => getSelection()?.type)).toBe('None');
	await page.keyboard.press('u');
	await expect(page.getByTestId('brush-controls')).toContainText('20');
	// A zig-zag at once, committed with Enter: the mask is the zig-zag's reach and the brush's radius.
	const zig = [point(80, 30), point(95, 60), point(110, 30), point(125, 60)];
	await page.mouse.move(zig[0]!.x, zig[0]!.y);
	await page.mouse.down();
	for (const p of zig.slice(1)) await page.mouse.move(p.x, p.y, { steps: 4 });
	await page.mouse.up();
	await page.keyboard.press('Enter');
	await page.getByTestId('class-picker').getByRole('option').first().click();
	await expect(page.getByTestId('annotate-count')).toContainText('1 annotation');
	const save = saved(page);
	await page.keyboard.press('Control+s');
	masksNear((await save).postDataJSON() as SaveBody, [
		{ left: 60, top: 10, right: 145, bottom: 80 },
	]);
});

test('a press the browser cancels gives up the brush stroke it began and keeps the strokes before it, and another pointer’s cancel gives up nothing', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openHolding(page, () => []);
	await fitted(page);
	const view = { zoom: 2, panX: 0, panY: 0 };
	const at = await stageView(page, view);
	const point = (x: number, y: number) => ({ x: at.x + x * view.zoom, y: at.y + y * view.zoom });
	const surface = page.getByTestId('image-stage-pointer');
	// Each press's pointer, read before the canvas takes the press.
	await page.evaluate(() =>
		addEventListener(
			'pointerdown',
			(e) => Object.assign(globalThis, { __pressed: (e as PointerEvent).pointerId }),
			true,
		),
	);
	/** The browser takes a pointer from the page (a native drag, a touch turned into a scroll): the press's own, or
	 *  another's. */
	const cancel = (whose: 'press' | 'another') =>
		surface.evaluate((el, whose) => {
			const pressed = (globalThis as unknown as { __pressed: number }).__pressed;
			el.dispatchEvent(
				new PointerEvent('pointercancel', {
					bubbles: true,
					pointerId: whose === 'press' ? pressed : pressed + 7,
					pointerType: 'mouse',
				}),
			);
		}, whose);
	const stroke = async (
		from: { x: number; y: number },
		to: { x: number; y: number },
		midway?: () => Promise<void>,
	) => {
		const [a, b] = [point(from.x, from.y), point(to.x, to.y)];
		await page.mouse.move(a.x, a.y);
		await page.mouse.down();
		await page.mouse.move((a.x + b.x) / 2, a.y, { steps: 2 });
		await midway?.();
		await page.mouse.move(b.x, b.y, { steps: 2 });
		await page.mouse.up();
	};
	await page.keyboard.press('u');
	await expect(page.getByTestId('brush-controls')).toContainText('20');
	// A stroke painted, and a second through which another pointer is cancelled: both are kept.
	await stroke({ x: 20, y: 40 }, { x: 60, y: 40 });
	await stroke({ x: 20, y: 100 }, { x: 60, y: 100 }, () => cancel('another'));
	// A third, its own press cancelled halfway: the rest of it, its release and the pointer crossing the picture after it
	// add nothing.
	await stroke({ x: 100, y: 40 }, { x: 140, y: 140 }, () => cancel('press'));
	const across = point(140, 10);
	await page.mouse.move(across.x, across.y, { steps: 4 });
	await page.keyboard.press('Enter');
	await page.getByTestId('class-picker').getByRole('option').first().click();
	const save = saved(page);
	await page.keyboard.press('Control+s');
	masksNear((await save).postDataJSON() as SaveBody, [
		{ left: 0, top: 20, right: 80, bottom: 120 },
	]);
});

test('masks past the memory budget release a whole page for the ones that come within reach, and every mask in view is drawn', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// One page of the atlas, 2048 × 2048 texels, and masks of 1024 × 1024 pixels: four fill a page. Four lie on the
	// picture and four far to its right, past the reach of the view the item opens at.
	await page.addInitScript(() => {
		const held = globalThis as unknown as { __workbenchMaskBytes: number; __layers: number[] };
		held.__workbenchMaskBytes = 2048 * 2048;
		held.__layers = [];
		const create = GPUDevice.prototype.createTexture;
		GPUDevice.prototype.createTexture = function (
			this: GPUDevice,
			descriptor: GPUTextureDescriptor,
		) {
			const texture = create.call(this, descriptor);
			if (texture.format === 'r8unorm') held.__layers.push(texture.depthOrArrayLayers);
			return texture;
		};
	});
	const SIDE = 1024;
	const counts = encodeMask(new Uint8Array(SIDE * SIDE * 4).fill(255), SIDE, SIDE);
	const FAR = 2000;
	const boxes = [0, FAR].flatMap((from) =>
		[0, 1, 2, 3].map((k) => ({ x: from + 20 + k * 40, y: 60, width: 20, height: 20 })),
	);
	const rows = boxes.map((box, i) =>
		shape({
			id: `m${i}`,
			shape_type: 'mask',
			...box,
			label: 'caption',
			mask: counts,
			mask_height: SIDE,
			mask_width: SIDE,
		}),
	);
	await openHolding(page, () => rows);
	await fitted(page);
	await stageAlone(page);
	/** Each mask's middle and the middle of the gap before it, on the page, with the view at `zoom` on image x `from`. */
	const lookAt = async (from: number, zoom: number, shown: number) => {
		const at = await stageView(page, { zoom, panX: 20 - from * zoom, panY: 0 });
		const spots = boxes
			.filter((box) => box.x >= from && box.x < from + shown)
			.map((box) => ({
				mask: { x: at.x + 20 + (box.x + 10 - from) * zoom, y: at.y + 70 * zoom },
				gap: { x: at.x + 20 + (box.x - 10 - from) * zoom, y: at.y + 70 * zoom },
			}));
		return spots;
	};
	/** Every mask in view drawn: its middle tinted, the gap beside it not. */
	const allDrawn = async (spots: Awaited<ReturnType<typeof lookAt>>) => {
		for (const { mask, gap } of spots) {
			const [inside, beside] = [
				await pixelAt(page, mask.x, mask.y),
				await pixelAt(page, gap.x, gap.y),
			];
			if (near(inside, beside, 8)) return false;
		}
		return true;
	};
	const layers = () =>
		page.evaluate(() => (globalThis as unknown as { __layers: number[] }).__layers);

	const onPicture = await lookAt(0, 4, 200);
	expect(onPicture).toHaveLength(4);
	await expect.poll(() => allDrawn(onPicture)).toBe(true);
	expect(await layers()).toEqual([1]);
	// The view moves to the far four: they need a page, and the one on the picture is out of the view's band, so it is
	// released whole and they are painted onto it. The atlas stays one page.
	const far = await lookAt(FAR, 4, 200);
	expect(far).toHaveLength(4);
	await expect.poll(() => allDrawn(far)).toBe(true);
	// And back: the far page released, the four on the picture painted again.
	await expect.poll(async () => allDrawn(await lookAt(0, 4, 200))).toBe(true);
	expect(await layers()).toEqual([1]);
	// All eight in view: no page may go, so the atlas grows past the budget rather than leave a mask in view undrawn.
	const both = await lookAt(0, 0.3, FAR + 200);
	expect(both).toHaveLength(8);
	await expect.poll(() => allDrawn(both)).toBe(true);
	expect(await layers()).toEqual([1, 2]);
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
	/** Why the command palette says a rectangle cannot be drawn now. */
	const rectangleIsOff = async (why: string): Promise<void> => {
		await page.keyboard.press('Control+k');
		const rectangle = page
			.getByRole('dialog', { name: 'Go to' })
			.getByRole('option', { name: /^Tool: Rectangle/ });
		await expect(rectangle).toHaveAttribute('aria-disabled', 'true');
		await expect(rectangle).toContainText(why);
		await page.keyboard.press('Escape');
		await expect(rectangle).toHaveCount(0);
	};
	await page.goto('/projects/pages/tasks/pages-t1');
	await expect(page.getByTestId('annotate-count')).toHaveText('Loading…');
	await expect(page.getByTestId('canvas-readonly')).toHaveCount(0);
	await rectangleIsOff('the item is still being opened');
	release();
	await expect(page.getByTestId('canvas-failure')).toContainText('Could not load');
	await expect(page.getByTestId('canvas-readonly')).toHaveText(
		'Read only: this item could not be opened',
	);
	await expect(page.getByRole('button', { name: 'Rectangle', exact: true })).toHaveCount(0);
	await rectangleIsOff('this item could not be opened');
	// Neither edit mode nor a model is offered on it, and nothing is said of labels nobody read.
	await expect(page.getByRole('button', { name: 'Edit mode' })).toHaveCount(0);
	await expect(page.getByTestId('assist-open')).toHaveCount(0);
	await expect(page.getByTestId('submit-check')).toHaveCount(0);
	// Its project takes an item with nothing on it, and still not one whose work nobody could read.
	await expect(page.getByTestId('task-submit')).toBeDisabled();
	await expect(page.getByTestId('task-submit')).toHaveAttribute(
		'title',
		'This item could not be opened',
	);
	await expect(page.getByTestId('annotations-unread')).toHaveText(
		'The item could not be opened, so its annotations are not listed.',
	);
	// Nor are a recording's regions or a text's spans counted.
	await fault(page, who, '/api/annotations/c41f0e2a9b7d3e15/0/1', 'fail');
	for (const [address, count] of [
		['/projects/sounds/tasks/sounds-t1', 'temporal-status'],
		['/projects/notes/tasks/notes-t1', 'text-span-count'],
	] as const) {
		await page.goto(address);
		await expect(page.getByTestId('canvas-readonly')).toHaveText(
			'Read only: this item could not be opened',
		);
		await expect(page.getByTestId(count).filter({ hasText: /\d/ })).toHaveCount(0);
	}
});

test('a task’s work in a label format this page does not read is refused on the canvas, naming both', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await fault(page, who, `/api/annotations/${UNIT}`, 'other-format');

	await page.goto('/projects/pages/tasks/pages-t1');

	await expect(page.getByTestId('canvas-failure')).toHaveText(
		'Could not load: the annotator answered a table that is label format 999, and this page reads label format 5: reload the page',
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
	await page.goto('/projects/pages/tasks/pages-bad');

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
		await page.goto('/projects/pages?tab=items');
		await page
			.getByRole('link', { name: `View ${key}`, exact: true })
			.and(page.locator(`[href="/projects/pages/tasks/${task}"]`))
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
	await page.goto('/projects/pages/tasks/pages-multi');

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
	await page.goto('/projects/letters/tasks/pages-t1');

	await expect(page).toHaveURL(/\/projects\/pages\/tasks\/pages-t1$/);
	await expect(page.getByTestId('annotate-count')).toContainText('2 annotations');
});

for (const item of [
	{
		name: 'a page, browsed',
		task: '/projects/pages/tasks/pages-t1?pass=browse',
		recording: false,
		row: ['letter-001', '0'],
		t: null,
		position: /^Page 1 of 2$/,
	},
	{
		name: 'a recording’s segment past its start',
		task: '/projects/letters/tasks/letters-t2',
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

		await page.getByRole('link', { name: 'Open in its dataset' }).click();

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
		await expect(map).toHaveAttribute('data-ready', 'true');
		await expect
			.poll(async () => {
				const [m, ring] = await Promise.all([
					map.boundingBox(),
					page.evaluate(
						() =>
							(window as unknown as { __atlasStats?: { marker: [number, number] | null } })
								.__atlasStats?.marker,
					),
				]);
				if (!m || !ring) return Infinity;
				return Math.hypot(ring[0] - m.width / 2, ring[1] - m.height / 2);
			})
			.toBeLessThan(1.5);

		await page.getByRole('link', { name: 'Back to the task' }).click();

		const back = item.task.replace(/[?.]/g, (c) => `\\${c}`);
		await expect(page).toHaveURL(new RegExp(`${back}$`));
		await expect(page.getByRole('link', { name: 'Open in its dataset' })).toBeVisible();
	});
}

test('the way back to a task leaves the dataset page and its address once another row is opened there', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openItem(page);
	await page.getByRole('link', { name: 'Open in its dataset' }).click();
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
	await expect(page.getByRole('link', { name: 'Open in its dataset' })).toHaveCount(0);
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
	await page.goto('/projects/pages/tasks/pages-t1');
	await expect(page.getByText('The picture could not be signed.')).toBeVisible();
	await expect(page.getByText('The viewer signs the media')).toBeVisible();

	await fault(page, who, '/api/signed-media', 'clear');
	await page.getByRole('button', { name: /try again/i }).click();
	await expect(page.getByTestId('annotate-count')).toContainText('2 annotations');
});

test('the filmstrip shows each item as its own dataset declares it, one nothing else on the page has read among them', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// The item open is of the letters, whose pages have thumbnails; the one after it, of the maps, whose have none.
	await page.route('**/api/datasets/lake~acme%24letters/descriptor*', async (route) => {
		const answer = await route.fetch();
		const described = await answer.json();
		described.declared.capabilities.frames = 'chunks.image';
		described.declared.frames = { thumbnail: 'page_thumb', thumbnail_mime: null };
		await route.fulfill({ response: answer, json: described });
	});
	await page.route('**/projects/pages/tasks?*', async (route) => {
		const answer = await route.fetch();
		const listed = await answer.json();
		for (const task of listed.details)
			if (task.task_id === 'pages-t2') task.source.where = 'lake~acme$maps';
		await route.fulfill({ response: answer, json: listed });
	});
	await openItem(page);

	const tiles = page.getByTestId('filmstrip-item').getByTestId('media-thumb-img');
	await expect(tiles).toHaveCount(2);
	// The mock viewer draws on each picture its document and the role its link was signed for.
	const drawn = () =>
		tiles.evaluateAll((pictures) =>
			Promise.all(
				pictures.map(async (img) => {
					const svg = await (await fetch((img as HTMLImageElement).src)).text();
					return /(\S+)<\/text>/.exec(svg)?.[1];
				}),
			),
		);
	await expect.poll(drawn).toEqual(['frame_thumbnail', 'frame']);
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
	// The item that is left fades out over the next one, here for longer than the test lasts.
	await page.addStyleTag({
		content:
			'::view-transition-old(*), ::view-transition-new(*) { animation-duration: 90s !important; }',
	});
	await stream.getByRole('link', { name: 'Next item' }).click();
	await expect(page).toHaveURL(/\/projects\/pages\/tasks\/pages-t2$/);
	const region = page.getByRole('application', {
		name: 'Labeling canvas: A map of the harbour · page 1',
	});
	await expect(region).toHaveAttribute('data-ready', 'true');
	await expect(region).toHaveAttribute('aria-busy', 'false');
	await expect(stream).toContainText('item 2 / 2');
	// Meanwhile a box is drawn on the next one.
	await drawBox(page, { x: 20, y: 20 }, { x: 40, y: 40 });
	await expect(page.getByTestId('annotate-count')).toContainText('1 annotation');
	expect(
		await page.evaluate(() =>
			document
				.getAnimations()
				.some(
					(a) => a instanceof CSSAnimation && a.animationName.startsWith('-ua-view-transition'),
				),
		),
	).toBe(true);
});

test('a drawn box opens the class picker at the shape: its keys class it, Escape discards it, and the panel names what keeps the item from being submitted @journey-label', async ({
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

	// Escape on a region just drawn: this task's classes are closed, so the box is not kept unclassed. The picker takes its
	// keys wherever the focus is.
	await page.keyboard.press('b');
	const a = await onScreen(page, { x: 70, y: 60 });
	const b = await onScreen(page, { x: 100, y: 90 });
	await page.mouse.move(a.x, a.y);
	await page.mouse.down();
	await page.mouse.move(b.x, b.y, { steps: 4 });
	await page.mouse.up();
	const picker = page.getByTestId('class-picker');
	await expect(picker.getByRole('option')).toHaveText([/figure\s+1/, /caption\s+2/]);
	await picker.getByRole('combobox').blur();
	await page.keyboard.press('Escape');
	await expect(picker).toBeHidden();
	await expect(page.getByTestId('canvas-notice')).toContainText(
		'every region on this task needs a class',
	);
	await expect(page.getByTestId('annotation-list').getByRole('button')).toHaveCount(2);
	// Read by the time the person goes on: it does not stand beside what they do next.
	await page.keyboard.press('Control+s');
	await expect(page.getByTestId('canvas-notice')).toHaveCount(0);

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
	await page.getByRole('button', { name: 'Back to list' }).click();
	await expect(page.getByTestId('shape-status')).toHaveText(/^Shapes\s*2 kept\s*1 proposed$/);
	// A model's proposal nobody kept or removed keeps the item from being submitted, counted in the annotator's words.
	await expect(panel.getByTestId('submit-check-proposals')).toHaveText(
		'1 proposal on this item is neither kept nor removed: keep or remove it before submitting',
	);
	await expect(panel.getByTestId('task-submit')).toBeDisabled();
	await panel.getByTestId('remove-all-proposals').click();
	await expect(panel.getByTestId('submit-check-proposals')).toHaveCount(0);
	await dropProvenance(page);
	await panel.getByTestId('task-submit').click();
	await expect(panel.getByTestId('task-panel-title')).toHaveText('In review');
	// The button is gone with what it did: the focus is on what the item is now.
	await expect(panel.getByTestId('task-panel-title')).toBeFocused();
});

test('a reviewer opens someone’s submission, reads it as theirs to review, and sends it back with a note @journey-review', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Reviewer');
	await page.goto('/projects/pages/tasks/pages-review');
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
	const note = panel.getByTestId('review-note');
	await expect(note).toHaveText('Reviewer: Box the legend too.');
	await expect(note.getByTitle(who.sub)).toHaveText('Reviewer');
});

test('a reviewer walks the judge’s order: reads what it flagged, finds the flagged label, and says whether the flag was right only by unticking it', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	// To review asks the judge about the items it had not read; the pass starts at the first flagged one.
	await page.goto('/projects/vetting?tab=review');
	await expect(page.getByTestId('review-judge')).toHaveText(
		'Checked by stand-in-judge: 3 flagged, 1 clear.',
	);
	await page.getByTestId('review-start').click();
	await expect(page).toHaveURL(/\/tasks\/vetting-b\?/);
	await ready(page);
	const panel = page.getByTestId('task-panel');
	const judge = panel.getByTestId('task-judge');
	await expect(judge.getByTestId('judge-by')).toHaveText('checked by stand-in-judge stand-in.1');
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

/** Set the version named `name` beside the item's own work. */
async function compareWith(page: Page, name: RegExp): Promise<void> {
	await page.getByTestId('compare-version').getByRole('combobox').click();
	await page.getByRole('option', { name }).click();
}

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

test('a text item whose dataset’s description names no text to label says where it is named, and one whose text is not in its tables says that', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	let left_out = {};
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/descriptor(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { declared: { display: { body: string | null } } };
		body.declared.display.body = null;
		await route.fulfill({ response: answer, json: { ...body, left_out } });
	});
	await page.goto('/projects/notes/tasks/notes-t1');
	await expect(page.getByTestId('text-canvas')).toContainText(
		'Name it under Body text, in the dataset’s Schema panel.',
	);

	left_out = { 'search.body': 'the body text, the column text, is not in notes' };
	await page.reload();
	await expect(page.getByTestId('text-canvas')).toContainText(
		'These items have no text to label: the body text, the column text, is not in notes.',
	);
});

test('a text item whose row cannot be read says so, and Try again shows its text', async ({
	consoleGuard,
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const rows = /\/api\/viewer\/api\/atlas\/chunks\/by-key/;
	consoleGuard.allowRefusal(500, rows, 'the test fails the read of the item');
	await page.route(rows, (route) => route.fulfill({ status: 500, json: { detail: 'broken' } }));
	await page.goto('/projects/notes/tasks/notes-t1');
	await expect(page.getByRole('alert')).toContainText("The item's text could not be read.");
	await page.unroute(rows);
	const again = page.waitForRequest(rows);
	await page.getByRole('button', { name: 'Try again' }).click();
	// In the table the item records it was read from, which is not always the one the dataset lists its items by first.
	expect((await again).postDataJSON()).toMatchObject({ table: 'lake~acme$letters$chunks' });
	await expect(page.getByTestId('text-document-line-0')).toHaveText(
		'The ships came into the harbour at dawn.',
	);
});

test('how to label a project opens beside the item the first time a person labels in it, and is one press away after', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const item = '/projects/notes/tasks/notes-t1';
	// Reading an item is not labelling it: the guide stands closed, and the first time is still to come.
	await page.goto(`${item}?pass=browse`);
	const guide = page.getByTestId('task-guide');
	const name = guide.getByRole('button', { name: 'How to label' });
	await expect(name).toHaveAttribute('aria-expanded', 'false');

	await page.goto(item);
	await expect(name).toHaveAttribute('aria-expanded', 'true');
	await expect(guide.getByTestId('guide-instructions')).toHaveText(
		'Mark every name. A ship is neither a person nor a place.',
	);
	// A class nothing is said of is left to the picker.
	await expect(guide.getByRole('term')).toHaveText([/^\s*person\s+Example\s*$/]);
	await expect(guide.getByRole('definition')).toHaveText(
		'A person named in the text, with their title.',
	);
	const example = await page
		.getByRole('link', { name: 'An example of person, in a new tab' })
		.evaluate((a: HTMLAnchorElement) => a.href);
	const opened = new URL(example);
	expect([decodeURIComponent(opened.pathname), opened.searchParams.getAll('row')]).toEqual([
		'/datasets/lake~acme$letters',
		['letter-001', '1'],
	]);

	await page.reload();
	await expect(page.getByTestId('text-canvas')).toHaveAttribute('data-ready', 'true');
	await expect(name).toHaveAttribute('aria-expanded', 'false');
	await name.click();
	await expect(guide.getByTestId('guide-instructions')).toBeVisible();
});

test('a text item is labelled by selecting its words: the picker classes a span, overlapping spans sit on lanes, an edge moves and comes back, a correction re-anchors them and is saved and read back in code points, and a class key relabels the chosen span', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const violations = await watchCsp(page);
	await page.goto('/projects/notes/tasks/notes-t1');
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

	// With edit mode off the words are only read: some selected stay selected, to copy, and mark nothing.
	const editMode = page.getByRole('button', { name: 'Edit mode' });
	const spanCount = page.getByTestId('text-span-count');
	await expect(spanCount).toHaveText('0 spans · select text, then a digit or Enter');
	await editMode.click();
	await expect(spanCount).toHaveText('0 spans');
	let at = await wordAt(line, 'harbour');
	// The browser tells of a selection a moment after the press that made it.
	const told = page.evaluate(
		() =>
			new Promise<string>((tell) =>
				document.addEventListener('selectionchange', () => {
					const words = String(window.getSelection()).trim();
					if (words !== '') tell(words);
				}),
			),
	);
	await page.mouse.dblclick(at.x, at.y);
	expect(await told).toBe('harbour');
	await page.keyboard.press('1');
	await expect(picker).toHaveCount(0);
	await expect(page.getByTestId('span-tag')).toHaveCount(0);
	await expect(notice).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Correct the text of line 1' })).toHaveCount(0);
	await editMode.click();

	// A word double-clicked, the one still selected included, is a span with its picker open; Escape on a task whose
	// classes are closed discards it.
	at = await wordAt(line, 'harbour');
	await page.mouse.dblclick(at.x, at.y);
	await expect(picker.getByRole('option')).toHaveText([
		/person\s+A person named in the text, with their title\.\s+1/,
		/place\s+2/,
	]);
	await page.keyboard.press('Escape');
	await expect(notice).toContainText('every span on this task needs a class');
	await expect(page.getByTestId('span-tag')).toHaveCount(0);

	// Its digit classes it.
	at = await wordAt(line, 'ships');
	await page.mouse.dblclick(at.x, at.y);
	await page.keyboard.press('1');
	await expect(notice).toHaveText('Labeled “person”');
	// The item's own text, saved with its first span, is no annotation beside it.
	await expect(page.getByTestId('annotation-detail')).toContainText('1 / 1');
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

	// With edit mode off the selected span has no handles, and its keys leave its edges where they are.
	await expect(page.getByTestId('span-handle-start')).toHaveCount(1);
	await editMode.click();
	await expect(page.getByTestId('span-handle-start')).toHaveCount(0);
	await page.keyboard.press('Alt+Shift+ArrowRight');
	await expect(line.getByTestId('span-stretch')).toHaveText(['ships', 'came']);
	await editMode.click();

	// The selected span's start moves a character with Alt+Shift+→, and an undo puts it back.
	await page.keyboard.press('Alt+Shift+ArrowRight');
	await expect(stretch('hips')).toHaveAttribute('title', 'person · place');
	await expect(stretch('s')).toHaveAttribute('title', 'person');
	await page.keyboard.press('Control+z');
	await expect(stretch('ships')).toHaveAttribute('title', 'person · place');

	// A class hidden in the Layers leaves its spans out of the text, and shown again they are back.
	const eyes = page.getByTestId('layer-panel');
	await eyes.getByRole('button', { name: 'Hide layer person' }).click();
	await expect(stretch('ships came')).toHaveAttribute('title', 'place');
	await expect(page.getByTestId('text-span-count')).toHaveText(/^2 spans · 1 hidden/);
	await eyes.getByRole('button', { name: 'Show layer person' }).click();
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
	// The editor opens with the focus in it, so what is typed next is its text and no key of the canvas's; Escape closes
	// it, and the focus is back where it was opened from.
	await correct.click();
	await expect(editor).toBeFocused();
	await page.keyboard.type('Hej 1 r ');
	await expect(editor).toHaveValue(/Hej 1 r /);
	await page.keyboard.press('Escape');
	await expect(editor).toHaveCount(0);
	await expect(correct).toBeFocused();
	await expect(line).toHaveText(/^The ships/);
	await correct.click();
	await editor.fill('𝔄t dawn the ships came into the harbour.');
	// One typed before edit mode went off waits in its editor, applied by no key or button until it is on again.
	const apply = page.getByRole('button', { name: 'Apply' });
	await editMode.click();
	await expect(apply).toBeDisabled();
	await expect(apply).toHaveAttribute('title', 'The canvas is in view mode');
	await editor.press('Enter');
	await expect(editor).toHaveValue('𝔄t dawn the ships came into the harbour.');
	await editMode.click();
	// The Enter that ends a word written with an input method is that word's, and applies nothing.
	await editor.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
	await apply.click();
	await expect(line).toHaveText(/^𝔄t dawn the ships/);
	await expect(stretch('ships')).toHaveAttribute('title', 'person · place');
	// Ctrl+S with a correction open, on its buttons too, applies it before it saves.
	await correct.click();
	await editor.fill('𝔄t dawn the ships came into the harbour. Then they left.');
	save = saved();
	await apply.press('Control+s');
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
	await page.goto('/projects/pages/tasks/pagesg-r1');
	await ready(page);
	const extra = { x: 96, y: 6, width: 48, height: 38 };
	const before = await settledPixels(page, extra);

	// The other replica's work is its own task's, read through the annotations door as the item's own is: never rows two
	// replicas could share.
	const draft = page.waitForRequest((req) => {
		const url = new URL(req.url());
		return (
			req.method() === 'GET' &&
			url.pathname.endsWith('/api/annotations/letter-002/0') &&
			url.searchParams.get('task') === 'pagesg-r2'
		);
	});
	await compareWith(page, /^r2 · /);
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

	// The other replica is named by its annotator's name, and the comparison names them as a person is named, their
	// principal its tooltip.
	await expect(page.getByTestId('compare-version').getByRole('combobox')).toHaveAccessibleName(
		'Compare with r2 · Bert Beta',
	);
	const comparedWith = page.getByTestId('compare-with').getByTestId('person');
	await expect(comparedWith).toHaveText('Bert Beta');
	await expect(comparedWith).toHaveAttribute('title', 'user:beta');

	// The holder of a replica of another consensus item, who may not review it, is offered no other replica to compare
	// (nor could read one: the annotator's door refuses it).
	const other = await browser.newContext();
	await as(other, 'Annotator');
	const holder = await other.newPage();
	await holder.goto(`${EDGE}/projects/pairs/tasks/pairs-g1-r1`);
	await ready(holder);
	await expect(holder.getByTestId('task-panel')).toBeVisible();
	await expect(holder.getByTestId('compare-panel')).toHaveCount(0);
	await other.close();
});

test('a shape taken in place of the item’s own keeps its relations, which an undo gives back as they were', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await page.goto('/projects/pages/tasks/pagesg-r1');
	await ready(page);
	const saved = () =>
		page.waitForRequest(
			(req) => req.method() === 'POST' && req.url().includes('/api/annotations/letter-002/0?'),
		);
	await relateFigureToCaption(page);
	const first = saved();
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	expect(((await first).postDataJSON() as { links: unknown[] }).links).toHaveLength(1);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	await compareWith(page, /^r2 · /);
	await page
		.getByTestId('compare-differences')
		.getByRole('listitem')
		.filter({ hasText: 'differs: caption' })
		.getByRole('button', { name: 'Take' })
		.click();
	const save = saved();
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await save).postDataJSON() as SaveBody & {
		links: { name: string; from_shape: string; to_shape: string }[];
	};
	expect(body.deletes).toEqual(['r1-cap']);
	expect(body.links).toEqual([
		{ name: 'caption_of', from_shape: 'r1-fig', to_shape: body.inserts[0]!.id },
	]);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	const undone = saved();
	await page.keyboard.press('Control+z');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const back = (await undone).postDataJSON() as typeof body;
	expect(back.links).toEqual([{ name: 'caption_of', from_shape: 'r1-fig', to_shape: 'r1-cap' }]);
});

test('a line taken in place of the item’s own keeps the words marked in it', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await page.goto('/projects/pairs/tasks/pairs-g3-r1');
	await ready(page);
	await compareWith(page, /^r2 · /);
	await page
		.getByTestId('compare-differences')
		.getByRole('listitem')
		.filter({ hasText: 'differs: caption' })
		.getByRole('button', { name: 'Take' })
		.click();
	const save = page.waitForRequest(
		(req) => req.method() === 'POST' && req.url().includes('/api/annotations/letter-002/0?'),
	);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await save).postDataJSON() as {
		inserts: Record<string, unknown>[];
		deletes: string[];
	};
	expect(body.deletes.toSorted()).toEqual(['g3-line', 'g3-word']);
	const line = body.inserts.find((row) => row['text'] === 'In Anno 1632 Lund');
	expect(body.inserts.filter((row) => row !== line)).toMatchObject([
		{ label: 'figure', parent_id: line?.['id'], char_start: 8, char_end: 12 },
	]);
});

test('another replica’s work that cannot be read is said in the compare panel, and nothing is compared', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await page.route('**/api/annotator/api/annotations/letter-002/0?*', async (route) => {
		const url = new URL(route.request().url());
		if (url.searchParams.get('task') !== 'pagesg-r2') return route.fallback();
		await route.fulfill({
			body: 'not an Arrow stream',
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '1',
			},
		});
	});
	await page.goto('/projects/pages/tasks/pagesg-r1');
	await ready(page);
	await compareWith(page, /^r2 · /);
	await expect(page.getByTestId('compare-panel').getByRole('alert')).toContainText(
		'The version could not be read:',
	);
	await expect(page.getByTestId('compare-summary')).toHaveCount(0);
});

/** Every read of an item's work the page has asked for (its rows, its history, a past save). */
function workAsked(page: Page): () => string[] {
	const asked: string[] = [];
	page.on('request', (r) => {
		if (r.method() === 'GET' && r.url().includes('/api/annotations/')) asked.push(r.url());
	});
	return () => asked;
}

test('a consensus replica nobody has claimed shows its picture and asks for no work until the reader claims it, takes their edits then, and lets go of it once they put it back, but for what they had not saved', async ({
	page,
	context,
}) => {
	const asked = workAsked(page);
	const who = await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	await page.goto('/projects/pairs/tasks/pairs-g2-r2');
	// The picture stands, and the side panel alone says what the reader can do about it, beside its button; its zoom
	// answers.
	await expect(page.getByTestId('image-stage')).toHaveAttribute('aria-busy', 'false');
	await expect(page.getByTestId('task-panel')).toContainText('Claim the item to label it.');
	await expect(page.getByTestId('canvas-read-only')).toHaveCount(0);
	await expect(page.getByTestId('canvas-readonly')).toHaveCount(0);
	await expect(page.getByTestId('annotations-withheld')).toHaveText(
		'Only the item’s annotator and its reviewers see its annotations.',
	);
	await expect(page.getByTestId('version-history')).toHaveCount(0);
	const zoom = page.getByRole('status', { name: 'Zoom level' });
	const fit = await zoom.textContent();
	await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
	await expect(zoom).not.toHaveText(fit ?? '');
	await expect(page.getByTestId('canvas-failure')).toHaveCount(0);
	expect(asked()).toEqual([]);

	// Claimed, the replica is the reader's: its work is read, once, and the canvas takes edits.
	await page.getByTestId('task-panel').getByTestId('task-claim').click();
	await ready(page);
	await expect(page.getByTestId('canvas-read-only')).toHaveCount(0);
	await expect(page.getByTestId('annotate-count')).toContainText('1 annotation');
	expect(asked()).toHaveLength(1);
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.click();
	await page.keyboard.press('2');
	const save = saved(page);
	await page.keyboard.press('Control+s');
	const request = await save;
	expect(new URL(request.url()).searchParams.get('task')).toBe('pairs-g2-r2');
	const body = request.postDataJSON() as SaveBody;
	expect(body.edits.map((e) => [e.id, e.label])).toEqual([['g2-fig', 'caption']]);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

	// Put back, its work is not the reader's to read: the history they had open goes, and the rows, from the list and
	// from the picture, as on a page opened now.
	const at = await stageView(page, { zoom: 2, panX: 40, panY: 40 });
	await stageAlone(page);
	await page.keyboard.press('Escape');
	/** How dark the picture's pixel on the figure's left edge is: it is white under it. */
	const inked = async () =>
		255 - Math.min(...(await pixelAt(page, Math.round(at.x) + 60, Math.round(at.y) + 100)));
	await expect.poll(inked).toBeGreaterThan(100);
	await page.getByTestId('version-history').getByRole('button', { name: 'History' }).click();
	await expect(page.getByTestId('version-history')).toContainText('current');
	const before = asked().length;
	await page.getByTestId('task-release').click();
	await expect(page.getByTestId('task-claim')).toBeVisible();
	await expect(page.getByTestId('version-history')).toHaveCount(0);
	await expect(page.getByTestId('annotations-withheld')).toBeVisible();
	await expect(page.getByTestId('shape-count')).toHaveCount(0);
	await expect(page.getByTestId('annotate-count')).toHaveCount(0);
	await expect.poll(inked).toBe(0);
	expect(asked()).toHaveLength(before);

	// Claimed again, it is read once, on the picture as it stood; and someone else taking it leaves what was not saved,
	// which is nowhere else, with the work it is on.
	await page.getByTestId('task-panel').getByTestId('task-claim').click();
	await expect(page.getByTestId('shape-count')).toHaveText('1');
	await expect.poll(inked).toBeGreaterThan(100);
	expect(asked()).toHaveLength(before + 1);
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^caption/ })
		.click();
	await page.keyboard.press('1');
	const taken = await page.request.post(
		`${EDGE}/api/viewer/__taken?${new URLSearchParams({ sub: who.sub, task: 'pairs-g2-r2' })}`,
	);
	expect(taken.ok()).toBe(true);
	await expect(page.getByTestId('canvas-notice')).toContainText('cannot be saved');
	await expect(page.getByTestId('annotations-withheld')).toHaveCount(0);
	await expect(page.getByTestId('shape-count')).toHaveText('1');
	await expect(page.getByTestId('version-history')).toHaveCount(0);
	expect(asked()).toHaveLength(before + 1);
});

test('a recording, a film and a text whose work the reader may not read are shown and ask for none of it, read it once when they may, and let go of it when they may no longer', async ({
	page,
	context,
}) => {
	const asked = workAsked(page);
	const who = await as(context, 'Annotator');
	let readable = false;
	await page.route('**/api/annotator/tasks/*', async (route) => {
		const answer = await route.fetch();
		const task = (await answer.json()) as Record<string, unknown>;
		await route.fulfill({ json: { ...task, replica_of: 'g', work_readable: readable } });
	});
	for (const [project, shown] of [
		['sounds', page.getByTestId('time-strip')],
		['films', page.getByTestId('image-stage').and(page.locator('[aria-busy=false]'))],
		['notes', page.getByTestId('text-canvas').getByText('harbour')],
	] as const) {
		const withheld = page.getByTestId('annotations-withheld');
		const count = page.getByTestId('shape-count');
		/** The item changes hands, so the page reads it again and is told whether its work may be read. */
		const turn = async (may: boolean): Promise<void> => {
			readable = may;
			const told = await page.request.post(
				`${EDGE}/api/viewer/__reclaim?${new URLSearchParams({ sub: who.sub, task: `${project}-t1` })}`,
			);
			expect(told.ok()).toBe(true);
		};
		readable = false;
		const before = asked().length;
		await page.goto(`/projects/${project}/tasks/${project}-t1`);
		await expect(shown.first()).toBeVisible();
		await expect(withheld).toBeVisible();
		await expect(page.getByText('Live updates connected')).toBeVisible();
		expect(asked()).toHaveLength(before);
		await turn(true);
		await expect(count).toBeVisible();
		expect(asked()).toHaveLength(before + 1);
		await turn(false);
		await expect(withheld).toBeVisible();
		await expect(count).toHaveCount(0);
		await expect(shown.first()).toBeVisible();
		await turn(true);
		await expect(count).toBeVisible();
		await expect(withheld).toHaveCount(0);
		await expect(page.getByTestId('canvas-failure')).toHaveCount(0);
		expect(asked()).toHaveLength(before + 2);
	}
});

test('a read of the work that failed is made again once the item is claimed', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotations\//,
		'the test fails the first read of the work',
	);
	await as(context, 'Annotator');
	await page.route(
		'**/api/annotator/api/annotations/**',
		(route) => route.fulfill({ status: 503, json: { detail: 'the annotator is restarting' } }),
		{ times: 1 },
	);
	await page.goto('/projects/letters/tasks/letters-t1');
	await expect(page.getByTestId('canvas-failure')).toContainText('the annotator is restarting');
	await page.getByTestId('task-panel').getByTestId('task-claim').click();
	await ready(page);
	await expect(page.getByTestId('canvas-failure')).toHaveCount(0);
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

test('a model asked from the canvas proposes shapes, each naming its model, version and score, and Keep all and Remove all are one action and one undo each @journey-assist', async ({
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
	// What the undo gave back is open: its count is the list's.
	await page.getByRole('button', { name: 'Back to list' }).click();
	await expect(shapes).toHaveText(/1 kept\s*3 proposed/);
	// Remove all is one action too, and one undo.
	const count = page.getByTestId('shape-count');
	await panelHead.getByTestId('remove-all-proposals').click();
	await expect(count).toHaveText('1');
	await page.keyboard.press('Control+z');
	await expect(count).toHaveText('4');
	await page.getByRole('button', { name: 'Back to list' }).click();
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
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');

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

test('an endpoint that does not answer in time, one that fails, and a deployment with none are each said, never as an empty answer @journey-assist', async ({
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
	await expect(page.getByTestId('canvas-notice').filter({ hasText: 'proposal' })).toHaveCount(0);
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

test('a reviewer judges three items in one pass by key: accepts one, fixes and accepts one only once its proposal is settled, sends one back @journey-review', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	let read = (): void => {};
	const unread = new Promise<void>((resolve) => (read = resolve));
	await page.route(/\/api\/annotator\/api\/annotations\//, async (route) => {
		await unread;
		await route.continue();
	});
	await page.goto('/projects/judging?tab=review');
	await page.getByTestId('review-start').click();
	const panel = page.getByTestId('task-panel');
	const walk = page.getByRole('navigation', { name: 'Reviewing' });
	// Work not read yet is not accepted unseen.
	await expect(panel.getByTestId('task-accept')).toBeDisabled();
	await page.keyboard.press('Shift+A');
	await expect(panel.getByTestId('task-failure')).toHaveText('The item is still being opened');
	read();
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
		'The checking model is unavailable: the model endpoint failed (500): stand-in-failing fails every ask',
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
	await openItems(page, 'To review');

	await expect(page.getByTestId('review-judge')).toHaveText(
		'The checking model is unavailable: the model endpoint failed (500): stand-in-failing fails every ask',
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
	await page.goto('/projects/films/tasks/films-t1');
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
	await page.goto('/projects/pages/tasks/pages-t1?perf=1');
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
	const rebuilds = async () => rebuildsOf(await canvasReading(page, 'labeling canvas'));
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

test('with perf=1 a canvas that counts its rebuilds reads them from its first frame, and one that counts none reads none', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// Every state the labeling canvas's readout is in from the page's start: its frames and its rebuilds.
	await page.addInitScript(() => {
		const states: [string | null, string | null][] = [];
		Object.assign(globalThis, { __readoutStates: states });
		new MutationObserver(() => {
			const shown = document.querySelector(
				'[data-testid="perf-readout"][data-canvas="labeling canvas"]',
			);
			if (shown)
				states.push([shown.getAttribute('data-frames'), shown.getAttribute('data-rebuilds')]);
		}).observe(document, { subtree: true, childList: true, attributes: true });
	});
	const readout = (name: string) =>
		page.locator(`[data-testid="perf-readout"][data-canvas="${name}"]`);
	const drawing = async (name: string): Promise<void> => {
		await expect
			.poll(async () => Number(await readout(name).getAttribute('data-frames')))
			.toBeGreaterThan(0);
	};
	// The item's rows held: the picture is drawn, and its shapes are not built, until they are read.
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(`**/api/annotator/api/annotations/${UNIT}?*`, async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		await held;
		await route.fallback();
	});
	await page.goto('/projects/pages/tasks/pages-t1?perf=1');
	await drawing('labeling canvas');
	release();
	await ready(page);
	const states = await page.evaluate(
		() =>
			(globalThis as unknown as { __readoutStates: [string | null, string | null][] })
				.__readoutStates,
	);
	const drawn = states.filter(([frames]) => Number(frames) > 0);
	expect(drawn.length).toBeGreaterThan(0);
	expect(drawn.filter(([, rebuilds]) => rebuilds === null)).toEqual([]);

	await page.goto('/datasets/lake~acme%24letters?max=atlas&perf=1');
	await drawing('atlas');
	await expect(readout('atlas')).not.toHaveAttribute('data-rebuilds');
});

test('with perf=1 each frame of a pan waits from its own pointer event, not from the one before', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/pages/tasks/pages-t1?perf=1');
	await ready(page);
	await fitted(page);
	await page.getByRole('button', { name: 'Pan', exact: true }).click();
	const box = await page.locator('canvas').first().boundingBox();
	if (!box) throw new Error('the canvas has no box');
	const waits = async () =>
		(await canvasReading(page, 'labeling canvas')).phases.wait.ms?.count ?? 0;
	const before = await waits();
	// Twenty steps, each once the one before has drawn its frame: a frame's wait is the time from its own step to its
	// work beginning, so it is a small part of the time between two steps, which a wait counted from the step before
	// would span.
	const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	const stepped: number[] = [];
	for (let step = 1; step <= 20; step += 1) {
		const drawn = await waits();
		stepped.push(performance.now());
		await page.mouse.move(from.x + step * 3, from.y + step * 2);
		await expect.poll(waits).toBeGreaterThan(drawn);
	}
	await page.mouse.up();
	const wait = (await canvasReading(page, 'labeling canvas')).phases.wait.ms!;
	expect(wait.count - before).toBeGreaterThanOrEqual(20);
	const gaps = stepped.slice(1).map((t, i) => t - stepped[i]!);
	gaps.sort((a, b) => a - b);
	expect(wait.median).toBeLessThan(gaps[gaps.length >> 1]! / 2);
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

/** Set the image stage's view (`@workbench/image/test-hooks`): image pixels per CSS pixel, where the picture's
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

/** Run the work the label layers leave to an idle moment (the chips' choice, an edit's fold) now, rather than wait for
 *  an idle moment the suite cannot see (`@workbench/image/test-hooks`); answers how much ran. */
async function runIdle(page: Page): Promise<number> {
	return page.evaluate(() =>
		(globalThis as unknown as { __workbenchRunIdle: () => number }).__workbenchRunIdle(),
	);
}

/** Count every buffer and texture write and every render pass begun, on any device of the page from its next load on;
 *  answers what a gesture made after the page settled costs of them. */
async function countGpuCalls(
	page: Page,
): Promise<(gesture: () => Promise<void>) => Promise<{ writes: number; passes: number }>> {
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
	const calls = () =>
		page.evaluate(() => ({
			...(window as unknown as { __gpuCalls: { writes: number; passes: number } }).__gpuCalls,
		}));
	return async (gesture) => {
		let before = await calls();
		await expect
			.poll(async () => {
				const now = await calls();
				const same = now.writes === before.writes && now.passes === before.passes;
				before = now;
				return same;
			})
			.toBe(true);
		await gesture();
		const after = await calls();
		return { writes: after.writes - before.writes, passes: after.passes - before.passes };
	};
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
	const shapes = page.getByTestId('annotate-count');
	const place = async (at: { x: number; y: number }, count: number) => {
		await page.keyboard.press('d');
		await page.mouse.click(at.x + ZOOM / 2, at.y + ZOOM / 2);
		// The class picker opens on the point, its filter focused: Enter picks the first class.
		await expect(page.getByTestId('class-picker')).toBeVisible();
		await page.keyboard.press('Enter');
		await expect(shapes).toContainText(`${count} annotations`);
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
	const costOf = await countGpuCalls(page);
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

	const panel = await openDisplay(page);
	const sliderOf = (name: string) => panel.getByRole('slider', { name });

	await sliderOf('Brightness').focus();
	const step = await costOf(async () => {
		await page.keyboard.press('ArrowRight');
		await expect(panel.getByText('1.05')).toHaveCount(1);
		await expect.poll(() => pixelAt(page, at.x, at.y)).not.toEqual(COLOUR);
	});
	expect(step).toEqual({ writes: 1, passes: 1 });

	// Brightness 1.2, contrast 1.4, saturation 0.5.
	for (let k = 0; k < 3; k++) await page.keyboard.press('ArrowRight');
	await sliderOf('Contrast').focus();
	for (let k = 0; k < 8; k++) await page.keyboard.press('ArrowRight');
	await sliderOf('Saturation').focus();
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

// ── The shapes, drawn by the workbench's own renderer on the image stage (#66, #84) ──

/** Hide the name chips, so a read is of the stage's own frame: the picture, the shapes, their fills, masks and links,
 *  and the tools' previews. */
async function stageAlone(page: Page): Promise<void> {
	await page.getByTestId('name-chips').evaluate((el) => ((el as HTMLElement).style.opacity = '0'));
}

/** An outline's alpha and width in CSS pixels, the app's defaults (`AnnotationLayer`'s `DEFAULT_STYLE`). */
const STROKE_ALPHA = 0.8;
const STROKE_PX = 2;
/** How far an outline's casing reaches past it each side, in CSS pixels (`shape-layer.ts`). */
const CASING_PX = 1;

test('a translucent outline covers each pixel within half its stroke once and none past it, its casing the pixel past that each side, at zoom 0.2, 1 and 8, as the CPU draws it: zigzags joined at 15°, 45°, 90° and 170°, strips of segments half, one and two strokes long, a closed ring, a box’s square corners and a line’s round caps', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(1000, 1000, () => [255, 255, 255]),
	);
	// Every outline in screen pixels from the picture's origin, within 200 of it, so at zoom 0.2 all of it is on the
	// picture.
	const paths: { points: number[]; closed: boolean }[] = [];
	// Zigzags of three 30-pixel segments, each join the angle named.
	[15, 45, 90, 170].forEach((angle, k) => {
		const turn = (((180 - angle) / 2) * Math.PI) / 180;
		const [dx, dy] = [30 * Math.cos(turn), 30 * Math.sin(turn)];
		const points: number[] = [];
		for (let j = 0; j < 4; j += 1) points.push(10 + j * dx, 10 + k * 45 + (j % 2 ? 30 - dy : 30));
		paths.push({ points, closed: false });
	});
	// Strips of twelve segments turning 60° each way, each segment half, one and two strokes long.
	[0.5, 1, 2].forEach((strokes, k) => {
		const length = strokes * STROKE_PX;
		const points = [120, 20 + k * 30];
		for (let j = 0; j < 12; j += 1) {
			const turn = ((j % 2 ? -30 : 30) * Math.PI) / 180;
			points.push(
				points.at(-2)! + length * Math.cos(turn),
				points.at(-1)! + length * Math.sin(turn),
			);
		}
		paths.push({ points, closed: false });
	});
	// A ring of sixteen points.
	const ring: number[] = [];
	for (let j = 0; j < 16; j += 1) {
		const t = (j / 16) * 2 * Math.PI;
		ring.push(150 + 22 * Math.cos(t), 125 + 22 * Math.sin(t));
	}
	paths.push({ points: ring, closed: true });
	const box = { x: 115, y: 158, width: 70, height: 30 };

	const ORIGIN = { x: 40.3, y: 40.2 };
	const clip = { left: 45, top: 45, width: 190, height: 190 };
	const bounds = (points: number[]) => {
		const xs = points.filter((_, i) => i % 2 === 0);
		const ys = points.filter((_, i) => i % 2 === 1);
		const [x, y] = [Math.min(...xs), Math.min(...ys)];
		return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
	};
	let rows: Row[] = [];
	await openHolding(page, () => rows);
	expect(await page.evaluate(() => devicePixelRatio)).toBe(1);
	for (const zoom of [0.2, 1, 8]) {
		const image = (v: number) => v / zoom;
		rows = [
			...paths.map(({ points, closed }, k) => {
				const polygon = points.map(image);
				return shape({
					id: `p${k}`,
					shape_type: closed ? 'polygon' : 'polyline',
					...bounds(polygon),
					polygon,
					label: 'figure',
				});
			}),
			shape({
				id: 'b',
				shape_type: 'bbox',
				x: image(box.x),
				y: image(box.y),
				width: image(box.width),
				height: image(box.height),
				label: 'figure',
			}),
		];
		await page.reload();
		await expect(page.getByTestId('annotate-count')).toContainText(
			`${rows.length.toLocaleString('en')} annotations`,
		);
		await ready(page);
		await fitted(page);
		const at = await stageView(page, { zoom, panX: ORIGIN.x, panY: ORIGIN.y });
		await stageAlone(page);
		const outlines: ReferenceOutline[] = [
			...paths.map(({ points, closed }) => ({
				kind: 'path' as const,
				points: points.map((v, i) => v + (i % 2 ? ORIGIN.y : ORIGIN.x)),
				closed,
			})),
			{
				kind: 'box',
				cx: ORIGIN.x + box.x + box.width / 2,
				cy: ORIGIN.y + box.y + box.height / 2,
				hw: box.width / 2,
				hh: box.height / 2,
			},
		];
		const pageClip = {
			x: Math.round(at.x) + clip.left,
			y: Math.round(at.y) + clip.top,
			width: clip.width,
			height: clip.height,
		};
		const region = { ...clip, left: pageClip.x - at.x, top: pageClip.y - at.y };
		const reference = referenceStrokes(outlines, STROKE_PX / 2, region);
		const casing = referenceCasing(
			referenceStrokes(outlines, STROKE_PX / 2 + CASING_PX, region),
			reference,
		);
		await expect
			.poll(
				async () => {
					const read = await pixelsIn(page, pageClip);
					// One layer's colour: the middle of what the pixels the reference puts in a stroke read, channel by channel.
					const middleOf = (verdicts: Uint8Array): Rgb => {
						const inside = read.filter((_, i) => verdicts[i] === INSIDE);
						return [0, 1, 2].map((c) => {
							const values = inside.map((rgb) => rgb[c]!).sort((x, y) => x - y);
							return values[values.length >> 1] ?? 255;
						}) as unknown as Rgb;
					};
					const layers = strokeLayers(
						read,
						[255, 255, 255],
						middleOf(reference),
						STROKE_ALPHA,
						middleOf(casing),
					);
					const few = (found: ReturnType<typeof strokeMismatch>) =>
						Object.fromEntries(Object.entries(found).map(([k, at]) => [k, at.slice(0, 5)]));
					return {
						stroke: few(
							strokeMismatch(
								reference,
								layers.map((n) => Math.max(n, 0)),
								clip.width,
							),
						),
						casing: few(
							strokeMismatch(
								casing,
								layers.map((n) => (n === CASING ? 1 : 0)),
								clip.width,
							),
						),
					};
				},
				{ message: `at zoom ${zoom}` },
			)
			.toEqual({
				stroke: { missing: [], extra: [], twice: [] },
				casing: { missing: [], extra: [], twice: [] },
			});
	}
});

test('a polygon’s inside is filled under its outline and a concave one’s notch is not; hiding its layer hides its fill', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	// A U, its notch between x 60 and 100 above y 100.
	const U = [20, 20, 140, 20, 140, 140, 100, 140, 100, 100, 60, 100, 60, 140, 20, 140];
	await openHolding(page, () => [
		shape({
			id: 'u',
			shape_type: 'polygon',
			x: 20,
			y: 20,
			width: 120,
			height: 120,
			polygon: U,
			label: 'figure',
		}),
	]);
	await fitted(page);
	const view = { zoom: 1, panX: 0.3, panY: 0.2 };
	const at = await stageView(page, view);
	await stageAlone(page);
	const colourAt = (x: number, y: number) =>
		pixelAt(page, Math.round(at.x) + x, Math.round(at.y) + y);
	/** How far a pixel is from the white picture. */
	const tint = (rgb: Rgb) => 255 - Math.min(...rgb);
	const places = { arm: [40, 120], body: [80, 60], notch: [80, 120], outside: [150, 150] } as const;
	const read = async () =>
		Object.fromEntries(
			await Promise.all(
				Object.entries(places).map(async ([name, [x, y]]) => [name, tint(await colourAt(x, y))]),
			),
		) as Record<keyof typeof places, number>;
	// The fill: a few percent of the class's colour, far lighter than its outline.
	await expect.poll(async () => (await read()).arm).toBeGreaterThan(4);
	const filled = await read();
	expect(filled.body).toBe(filled.arm);
	expect(filled.arm).toBeLessThan(60);
	expect({ notch: filled.notch, outside: filled.outside }).toEqual({ notch: 0, outside: 0 });

	await page.getByRole('button', { name: 'Hide layer figure' }).click();
	await expect.poll(async () => (await read()).arm).toBe(0);
	expect(await read()).toEqual({ arm: 0, body: 0, notch: 0, outside: 0 });
});

/** `colour` (`#rrggbb`) over the white picture at `alpha`. */
const overWhite = (colour: string, alpha: number): Rgb =>
	[1, 3, 5].map((k) =>
		Math.round(255 * (1 - alpha) + parseInt(colour.slice(k, k + 2), 16) * alpha),
	) as Rgb;

test('fills, outlines and masks are drawn as strongly as their sliders say, each switched off alone and none of them where a person works; a step is one uniform written and one pass drawn, and Reset draws the first frame again', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const costOf = await countGpuCalls(page);
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	const covered = encodeMask(new Uint8Array(40 * 40 * 4).fill(255), 40, 40);
	const at40 = { width: 40, height: 40, label: 'figure' };
	await openHolding(page, () => [
		shape({ id: 'b', shape_type: 'bbox', x: 10, y: 10, ...at40 }),
		shape({
			id: 'm',
			shape_type: 'mask',
			x: 60,
			y: 10,
			...at40,
			mask: covered,
			mask_height: 40,
			mask_width: 40,
		}),
		shape({
			id: 'p',
			shape_type: 'bbox',
			x: 10,
			y: 60,
			...at40,
			status: 'prediction',
			source: 'model:stand-in-detector',
			model_version: '1',
			confidence: 0.8,
		}),
	]);
	await fitted(page);
	const panel = page.getByTestId('layer-panel');
	await panel.getByRole('button', { name: 'Colour of layer figure' }).click();
	const figure = await page.getByRole('textbox', { name: 'Hex' }).inputValue();
	await page.keyboard.press('Escape');
	await stageAlone(page);
	// Half a pixel off the grid, so an edge runs through the middle of a column of pixels and covers it whole.
	const view = { zoom: 3, panX: 0.5, panY: 0.5 };
	const stage = await stageView(page, view);
	// In from the stage's edge, where the ring of its focus is drawn.
	const region = {
		x: Math.round(stage.x) + 10,
		y: Math.round(stage.y) + 10,
		width: 300,
		height: 300,
	};
	const frame = () => pixelsIn(page, region);
	const pixel = ([x, y]: readonly [number, number]) => (y * 3 - 10) * 300 + (x * 3 - 10);
	const places = {
		fill: [30, 30],
		outline: [10, 30],
		masks: [80, 30],
		proposal: [10, 80],
	} as const;
	/** Wait until each place is the class's colour over white at the alpha `want` names. */
	const drawnAt = (want: Record<keyof typeof places, number>) =>
		expect
			.poll(async () => {
				const now = await frame();
				return Object.entries(places)
					.map(([name, at]) => [name, now[pixel(at)]!] as const)
					.filter(
						([name, rgb]) => !near(rgb, overWhite(figure, want[name as keyof typeof places]), 2),
					)
					.map(([name, rgb]) => `${name}: ${rgb.join(' ')}`);
			})
			.toEqual([]);
	const bare = () =>
		expect.poll(async () => (await frame()).filter((rgb) => Math.min(...rgb) < 255).length).toBe(0);
	const light = 1 - PROPOSAL.light;
	const asDefault = { fill: 0.08, outline: 0.8, masks: 0.45, proposal: light };
	await drawnAt(asDefault);
	const first = await frame();
	const count = page.getByTestId('annotate-count');
	await expect(count).toHaveText('3 annotations');

	// Each part off alone, then all of them, which the corner says; what is selected or under the pointer is drawn still.
	let display = await openDisplay(page);
	await display.getByRole('button', { name: 'Hide fill' }).click();
	await drawnAt({ ...asDefault, fill: 0 });
	await display.getByRole('button', { name: 'Hide outline' }).click();
	await drawnAt({ fill: 0, outline: 0, masks: 0.45, proposal: 0 });
	await expect(count).toHaveText('3 annotations · 2 hidden');
	await display.getByRole('button', { name: 'Hide masks' }).click();
	await page.keyboard.press('Escape');
	await bare();
	await expect(count).toHaveText('3 annotations · 3 hidden');
	const HIGHLIGHT = '#3b82f6';
	const drawnIn = async (name: keyof typeof places) => (await frame())[pixel(places[name])]!;
	await page.mouse.move(region.x + 80, region.y + 80);
	await expect
		.poll(async () => near(await drawnIn('outline'), overWhite(HIGHLIGHT, 0.8), 2))
		.toBe(true);
	await page.mouse.click(region.x + 230, region.y + 80);
	await page.mouse.move(0, 0);
	await expect
		.poll(async () => near(await drawnIn('masks'), overWhite(HIGHLIGHT, 0.45), 2))
		.toBe(true);
	await page.keyboard.press('Escape');
	await bare();
	display = await openDisplay(page);
	for (const part of ['fill', 'outline', 'masks'])
		await display.getByRole('button', { name: `Show ${part}` }).click();
	await expect.poll(frame).toEqual(first);

	// One step of a slider, then every part as strong as it goes: the class's colour itself.
	await display.getByRole('slider', { name: 'Outline opacity' }).focus();
	const step = await costOf(async () => {
		await page.keyboard.press('ArrowRight');
		await expect(display.getByText('81%')).toHaveCount(1);
		await drawnAt({ ...asDefault, outline: 0.81 });
	});
	expect(step).toEqual({ writes: 1, passes: 1 });
	for (const part of ['Fill', 'Outline', 'Masks']) {
		await display.getByRole('slider', { name: `${part} opacity` }).focus();
		await page.keyboard.press('End');
	}
	await page.keyboard.press('Escape');
	await drawnAt({ fill: 1, outline: 1, masks: 1, proposal: light });

	// The class's own opacity is a share of each part's: about half, a press in the middle of its slider.
	await panel.getByRole('button', { name: 'Colour of layer figure' }).click();
	const picker = page.getByRole('dialog', { name: 'Colour of layer figure' });
	await picker.locator('[data-slot="slider"]').last().click();
	const said = await picker.getByRole('slider', { name: 'Opacity' }).getAttribute('aria-valuetext');
	const share = Number.parseInt(said ?? '', 10) / 100;
	expect(share).toBeCloseTo(0.5, 1);
	await drawnAt({ fill: share, outline: share, masks: share, proposal: light * share });
	await picker.getByRole('button', { name: 'Reset' }).click();
	await page.keyboard.press('Escape');

	display = await openDisplay(page);
	await display.getByRole('button', { name: 'Hide names' }).click();
	await expect(page.getByTestId('name-chip')).toHaveCount(0);
	const reset = display.getByRole('button', { name: 'Reset labels' });
	await reset.click();
	await expect(reset).toBeDisabled();
	await expect(page.getByTestId('name-chip')).toHaveCount(3);
	await expect.poll(frame).toEqual(first);
});

test('a key pressed in a popover over the canvas is the popover’s: nothing under it is labeled, kept, deleted or let go of', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const at40 = { shape_type: 'bbox', width: 40, height: 40 };
	await openHolding(page, () => [
		shape({ id: 'a', x: 10, y: 10, ...at40, label: 'figure' }),
		shape({ id: 'b', x: 60, y: 10, ...at40, label: 'figure' }),
	]);
	const count = page.getByTestId('annotate-count');
	const back = page.getByRole('button', { name: 'Back to list' });
	const panel = page.getByTestId('layer-panel');
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^figure/ })
		.first()
		.click();
	await expect(back).toBeVisible();
	const over = [
		['Display', 'Fill opacity', () => openDisplay(page)],
		[
			'Colour of layer figure',
			'Saturation and brightness',
			() => panel.getByRole('button', { name: 'Colour of layer figure' }).click(),
		],
	] as const;
	for (const [name, slider, open] of over) {
		await open();
		const popover = page.getByRole('dialog', { name, exact: true });
		await popover.getByRole('slider', { name: slider }).focus();
		for (const key of ['2', 'Enter', 'j', 'Backspace', 'Delete', 'Escape'])
			await page.keyboard.press(key);
		await expect(popover).toHaveCount(0);
		await expect(count).toHaveText('2 annotations');
		await expect(back).toBeVisible();
	}

	// Nor is one pressed with the focus on the page, where a button that is off once it is pressed leaves it.
	await panel.getByRole('button', { name: 'Colour of layer figure' }).click();
	const picker = page.getByRole('dialog', { name: 'Colour of layer figure', exact: true });
	await picker.getByRole('slider', { name: 'Hue' }).press('ArrowRight');
	await picker.getByRole('button', { name: 'Reset' }).click();
	await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('BODY');
	for (const key of ['2', 'Delete', 'Escape']) await page.keyboard.press(key);
	await expect(picker).toHaveCount(0);
	await expect(count).toHaveText('2 annotations');
	await expect(back).toBeVisible();

	await back.click();
	await expect(panel.getByRole('listitem').filter({ hasText: 'figure' })).toHaveText(/2\s*$/);
});

test('a hidden shape is drawn while it is selected, by its row too, takes its edits, and is left out again once it is let go of', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	await openHolding(page, () => [
		shape({ id: 'a', shape_type: 'bbox', x: 10, y: 10, width: 40, height: 40, label: 'figure' }),
		shape({ id: 'b', shape_type: 'bbox', x: 100, y: 10, width: 20, height: 20, label: 'caption' }),
	]);
	const count = page.getByTestId('annotate-count');
	const eye = page
		.getByTestId('layer-panel')
		.getByRole('button', { name: /^(Hide|Show) layer figure$/ });
	const row = page.getByTestId('annotation-list').getByRole('button', { name: /^figure/ });
	/** Whether the box's left edge is drawn with it at image `x`, over the white picture, between two of its handles. */
	const drawnAt = async (x: number): Promise<boolean> => {
		await stageAlone(page);
		const stage = await stageView(page, { zoom: 3, panX: 0.5, panY: 0.5 });
		const edge = await pixelAt(page, Math.round(stage.x) + x * 3, Math.round(stage.y) + 63);
		return !near(edge, [255, 255, 255], 2);
	};
	await eye.click();
	await expect(count).toHaveText('2 annotations · 1 hidden');
	await expect.poll(() => drawnAt(10)).toBe(false);

	await row.click();
	await expect(count).toHaveText('2 annotations');
	await expect.poll(() => drawnAt(10)).toBe(true);
	// Hidden once more while it is selected it stays, and a press on it moves it.
	await eye.click();
	await eye.click();
	await expect(count).toHaveText('2 annotations');
	const stage = await stageView(page, { zoom: 3, panX: 0.5, panY: 0.5 });
	await page.mouse.move(stage.x + 90, stage.y + 90);
	await page.mouse.down();
	await page.mouse.move(stage.x + 120, stage.y + 90, { steps: 4 });
	await page.mouse.up();
	await expect.poll(() => drawnAt(20)).toBe(true);
	await page.keyboard.press('Escape');
	await expect(count).toHaveText('2 annotations · 1 hidden');
	await expect.poll(() => drawnAt(20)).toBe(false);
});

test('a class that only names the whole item has no eye, and naming the item by one shows no hidden shape again', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openHolding(page, () => [
		shape({ id: 'a', shape_type: 'bbox', x: 10, y: 10, width: 40, height: 40, label: 'letter' }),
		shape({ id: 't', shape_type: 'tag', label: 'map' }),
	]);
	const count = page.getByTestId('annotate-count');
	const panel = page.getByTestId('layer-panel');
	await expect(panel.getByRole('button', { name: 'Colour of layer map' })).toBeVisible();
	await expect(panel.getByRole('button', { name: 'Hide layer map' })).toHaveCount(0);
	const nameAt = async (label: string) =>
		(await panel.getByText(label, { exact: true }).boundingBox())!.x;
	expect(await nameAt('map'), 'the names stand in one column').toBe(await nameAt('letter'));
	await panel.getByRole('button', { name: 'Hide layer letter' }).click();
	await expect(count).toHaveText('2 annotations · 1 hidden');
	await page.getByTestId('classify-letter').click();
	await expect(count).toHaveText('3 annotations · 1 hidden');
});

test('a class has the colour and the opacity a person gave it on the picture, in the list and in the class picker, on the project’s next item after a reload too, until they give it its own back', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	await openItem(page);
	const square = page.getByRole('button', { name: 'Colour of layer figure' });
	const picker = page.getByRole('dialog', { name: 'Colour of layer figure' });
	const hex = picker.getByRole('textbox', { name: 'Hex' });
	const mark = page.getByTestId('annotation-list').getByTitle('figure').first();
	/** What the figure's left edge, at image x 10, is drawn in, over the white picture. */
	const edge = async (): Promise<Rgb> => {
		await stageAlone(page);
		const stage = await stageView(page, { zoom: 3, panX: 0.5, panY: 0.5 });
		return pixelAt(page, Math.round(stage.x) + 30, Math.round(stage.y) + 90);
	};
	const drawnIn = (colour: string, alpha: number) =>
		expect.poll(async () => near(await edge(), overWhite(colour, alpha), 2)).toBe(true);

	await square.click();
	const own = await hex.inputValue();
	await page.keyboard.press('Escape');
	await drawnIn(own, 0.8);

	// A colour typed, and the least opacity a class is drawn at: the eye is what hides one.
	await square.click();
	await hex.fill('#008000');
	await picker.getByRole('slider', { name: 'Opacity' }).focus();
	await page.keyboard.press('Home');
	await expect(picker.getByRole('slider', { name: 'Opacity' })).toHaveAttribute(
		'aria-valuetext',
		'10%',
	);
	await page.keyboard.press('Escape');
	await drawnIn('#008000', 0.8 * 0.1);
	await expect(mark).toHaveCSS('background-color', 'rgb(0, 128, 0)');

	// The project's other item, on a page loaded again: it holds nothing yet, and a figure has the same colour there
	// before one is drawn, and is offered in it.
	await page.goto('/projects/pages/tasks/pages-t2');
	await ready(page);
	await expect(page.getByTestId('annotate-count')).toHaveText('0 annotations');
	await square.click();
	await expect(hex).toHaveValue('#008000');
	await page.keyboard.press('Escape');
	await drawBox(page, { x: 10, y: 10 }, { x: 60, y: 50 });
	const list = page.getByTestId('annotation-list');
	await list.getByRole('button', { name: /^figure/ }).click();
	await page.keyboard.press('c');
	await expect(
		page
			.getByTestId('class-picker')
			.getByRole('option', { name: /figure/ })
			.locator('[style*="background-color"]'),
	).toHaveCSS('background-color', 'rgb(0, 128, 0)');
	await page.keyboard.press('Escape');
	await page.keyboard.press('Control+z');
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('annotate-count')).toHaveText('0 annotations');

	// And the first item, opened again, as it was left.
	await openItem(page);
	await drawnIn('#008000', 0.8 * 0.1);
	await square.click();
	const back = picker.getByRole('button', { name: 'Reset' });
	await back.click();
	await expect(back).toBeDisabled();
	await expect(hex).toHaveValue(own);
	// Its own colour chosen, or all of its opacity, leaves nothing to reset either.
	await hex.fill('#008000');
	await expect(back).toBeEnabled();
	await hex.fill(own);
	await expect(back).toBeDisabled();
	await picker.getByRole('slider', { name: 'Opacity' }).focus();
	await page.keyboard.press('ArrowLeft');
	await expect(back).toBeEnabled();
	await page.keyboard.press('ArrowRight');
	await expect(back).toBeDisabled();
	await page.keyboard.press('Escape');
	await drawnIn(own, 0.8);
	await expect(mark).not.toHaveCSS('background-color', 'rgb(0, 128, 0)');
});

test('one eye hides every shape of a kind and the corner counts them; a class hidden stays so in the tab, and is shown again by a person drawing a shape of it, putting one back or giving a shape that class', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const square = (x: number, y: number, row: Row): Row =>
		shape({ x, y, width: 30, height: 30, ...row });
	const ring = (x: number, y: number) => [x, y, x + 30, y, x + 30, y + 30, x, y + 30];
	await openHolding(page, () => [
		square(10, 10, { id: 'a', shape_type: 'polygon', polygon: ring(10, 10), label: 'figure' }),
		square(60, 10, { id: 'b', shape_type: 'polygon', polygon: ring(60, 10), label: 'caption' }),
		square(10, 60, { id: 'c', shape_type: 'bbox', label: 'figure' }),
	]);
	const count = page.getByTestId('annotate-count');
	const panel = page.getByTestId('layer-panel');
	const eye = (name: string) => panel.getByRole('button', { name, exact: true });
	const chips = page.getByTestId('name-chip');
	await expect(chips).toHaveCount(3);

	// Kept for every item of this browser, until they are shown again.
	await (await openDisplay(page)).getByRole('button', { name: 'Hide polygons' }).click();
	await expect(count).toHaveText('3 annotations · 2 hidden');
	await page.reload();
	await ready(page);
	await expect(count).toHaveText('3 annotations · 2 hidden');
	await expect(chips).toHaveText(['figure']);
	await (await openDisplay(page)).getByRole('button', { name: 'Show polygons' }).click();
	await page.keyboard.press('Escape');
	await expect(count).toHaveText('3 annotations');
	await expect(chips).toHaveCount(3);

	await eye('Hide layer figure').click();
	await expect(count).toHaveText('3 annotations · 2 hidden');
	await page.reload();
	await ready(page);
	await expect(count).toHaveText('3 annotations · 2 hidden');
	await expect(chips).toHaveText(['caption']);

	// Drawn, a figure is shown with the rest of its class, and what its class was is no longer said once that is undone.
	const notice = page.getByTestId('canvas-notice');
	await drawBox(page, { x: 110, y: 110 }, { x: 140, y: 140 });
	await expect(count).toHaveText('4 annotations');
	await expect(notice).toHaveText('Labeled “figure”');
	await page.keyboard.press('Control+z');
	await expect(notice).toHaveCount(0);
	await page.keyboard.press('Control+Shift+z');
	// Deleted, its class hidden and the deletion undone, it is shown again.
	await page.keyboard.press('Delete');
	await expect(count).toHaveText('3 annotations');
	await eye('Hide layer figure').click();
	await expect(count).toHaveText('3 annotations · 2 hidden');
	await page.keyboard.press('Control+z');
	await expect(count).toHaveText('4 annotations');

	// The caption, given a class that is hidden, shows it.
	await eye('Hide layer figure').click();
	await page.getByRole('button', { name: 'Back to list' }).click();
	await page
		.getByTestId('annotation-list')
		.getByRole('button', { name: /^caption/ })
		.click();
	await page.keyboard.press('1');
	await expect(count).toHaveText('4 annotations');
	await expect(eye('Hide layer figure')).toBeVisible();

	// A shape drawn while its kind is hidden and its parts are switched off shows its kind, by the part it is seen by.
	let display = await openDisplay(page);
	for (const what of ['rectangles', 'fill', 'outline'])
		await display.getByRole('button', { name: `Hide ${what}` }).click();
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await expect(count).toHaveText('4 annotations · 4 hidden');
	await drawBox(page, { x: 60, y: 110 }, { x: 90, y: 140 });
	await expect(count).toHaveText('5 annotations');
	display = await openDisplay(page);
	for (const shown of ['Hide rectangles', 'Hide outline', 'Show fill'])
		await expect(display.getByRole('button', { name: shown })).toBeVisible();
});

test('a shape has its class’s colour whatever the layers are grouped by; a layer’s colour goes over it, and is gone with the grouping; a class hidden before stays hidden, and is said and shown from there', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	const at40 = { shape_type: 'bbox', width: 40, height: 40 };
	await openHolding(page, () => [
		shape({ id: 'a', x: 10, y: 10, ...at40, label: 'figure', group: 'one' }),
		shape({ id: 'b', x: 60, y: 10, ...at40, label: 'caption' }),
		shape({
			id: 'c',
			x: 10,
			y: 60,
			...at40,
			label: 'figure',
			status: 'reviewed',
			reviewer: 'dex~alma',
		}),
	]);
	await fitted(page);
	const panel = page.getByTestId('layer-panel');
	const count = page.getByTestId('annotate-count');
	const groupBy = async (column: string) => {
		await page.getByLabel('Group annotations by column').click();
		await page.getByRole('option', { name: column, exact: true }).click();
	};
	const colourOf = async (layer: string) => {
		await panel.getByRole('button', { name: `Colour of layer ${layer}` }).click();
		const hex = page.getByRole('textbox', { name: 'Hex' });
		const value = await hex.inputValue();
		await page.keyboard.press('Escape');
		await expect(hex).toHaveCount(0);
		return value;
	};
	const figure = await colourOf('figure');
	const caption = await colourOf('caption');
	await stageAlone(page);
	const stage = await stageView(page, { zoom: 3, panX: 0.5, panY: 0.5 });
	/** Wait until the left edges of the three boxes are these colours over white. */
	const drawnIn = (...colours: string[]) =>
		expect
			.poll(async () => {
				const edges = await Promise.all(
					[
						[10, 30],
						[60, 30],
						[10, 80],
					].map(([x, y]) =>
						pixelAt(page, Math.round(stage.x) + x! * 3, Math.round(stage.y) + y! * 3),
					),
				);
				return edges.map((rgb, k) => near(rgb, overWhite(colours[k]!, 0.8), 2));
			})
			.toEqual([true, true, true]);
	await drawnIn(figure, caption, figure);

	// A layer of two classes has no one colour, until it is given one.
	await groupBy('Status');
	await drawnIn(figure, caption, figure);
	expect([await colourOf('kept'), await colourOf('reviewed')]).toEqual(['', figure]);
	await panel.getByRole('button', { name: 'Colour of layer kept' }).click();
	await page.getByRole('textbox', { name: 'Hex' }).fill('#008000');
	await page.keyboard.press('Escape');
	await drawnIn('#008000', '#008000', figure);
	await panel.getByRole('button', { name: 'Hide layer reviewed' }).click();
	await expect(count).toHaveText('3 annotations · 1 hidden');

	// By who last changed each, that one named as a person is.
	await groupBy('Person');
	await expect(count).toHaveText('3 annotations');
	await panel.getByRole('button', { name: 'Colour of layer alma' }).click();
	await page.getByRole('textbox', { name: 'Hex' }).fill('#008000');
	await page.keyboard.press('Escape');
	await drawnIn(figure, caption, '#008000');

	// The list marks the one left out; a shape put into a hidden group shows that group again.
	await groupBy('Group');
	await panel.getByRole('button', { name: 'Hide layer one' }).click();
	await expect(count).toHaveText('3 annotations · 1 hidden');
	const list = page.getByTestId('annotation-list');
	await expect(list.getByRole('listitem').filter({ hasText: 'hidden' })).toHaveCount(1);
	await list.getByRole('button', { name: /^caption/ }).click();
	await page.getByRole('textbox', { name: 'Group', exact: true }).fill('one');
	await page.getByRole('button', { name: 'Back to list' }).click();
	await expect(count).toHaveText('3 annotations');
	await expect(list.getByRole('listitem').filter({ hasText: 'hidden' })).toHaveCount(0);

	await groupBy('Label');
	await expect(count).toHaveText('3 annotations');
	await drawnIn(figure, caption, figure);
	await panel.getByRole('button', { name: 'Hide layer figure' }).click();
	await groupBy('Status');
	await expect(count).toHaveText('3 annotations · 2 hidden');
	await expect(panel.getByText('Hidden by class: figure')).toBeVisible();
	await panel.getByRole('button', { name: 'Show the hidden classes' }).click();
	await expect(panel.getByText('Hidden by class')).toHaveCount(0);
	await expect(count).toHaveText('3 annotations');
	await drawnIn(figure, caption, figure);
});

test('a link is drawn as a line with an arrowhead at the value’s end, and follows the key when it is dragged', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	await openHolding(
		page,
		() => [
			shape({ id: 'k', shape_type: 'bbox', x: 20, y: 70, width: 20, height: 20, label: 'figure' }),
			shape({
				id: 'v',
				shape_type: 'bbox',
				x: 120,
				y: 70,
				width: 20,
				height: 20,
				label: 'caption',
			}),
		],
		[{ name: 'caption_of', from_shape: 'k', to_shape: 'v' }],
	);
	await fitted(page);
	const view = { zoom: 2, panX: 0.3, panY: 0.2 };
	const at = await stageView(page, view);
	await stageAlone(page);
	/** The page pixel an image point is drawn in. */
	const pixel = (x: number, y: number) => ({
		x: Math.round(at.x) + Math.floor(view.panX + x * view.zoom),
		y: Math.round(at.y) + Math.floor(view.panY + y * view.zoom),
	});
	/** A link's amber, at 90 % over the white picture. */
	const amber = ([r, g, b]: Rgb) => r > 200 && g > 120 && g < 200 && b < 90;
	/** How many pixels of the column through image x, between the boxes' top and bottom edges, are the link's. */
	const across = async (x: number) => {
		const top = pixel(x, 72);
		const column = await pixelsIn(page, { x: top.x, y: top.y, width: 1, height: 32 });
		return column.filter(amber).length;
	};
	// The line from centre to centre, 2 pixels wide; the head at the value's end, 12 pixels across at its base.
	await expect.poll(() => across(80)).toBeGreaterThanOrEqual(2);
	const widths = {
		nearKey: await across(45),
		middle: await across(80),
		nearValue: await across(125),
	};
	expect(widths.nearKey).toBe(widths.middle);
	expect(widths.middle).toBeLessThanOrEqual(3);
	expect(widths.nearValue).toBeGreaterThanOrEqual(7);

	// The key dragged 30 units up by its middle: the line runs from there, and no longer where it ran.
	const from = pixel(30, 80);
	const to = pixel(30, 50);
	await page.mouse.click(from.x, from.y);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	// At image x 80, halfway, the line is at y 65, while the key is held where the pointer has it as after its release.
	const halfway = pixel(80, 65);
	const before = pixel(80, 80);
	await expect.poll(async () => amber(await pixelAt(page, halfway.x, halfway.y))).toBe(true);
	expect(amber(await pixelAt(page, before.x, before.y))).toBe(false);
	await page.mouse.up();
	await page.mouse.move(0, 0);
	await expect.poll(async () => amber(await pixelAt(page, halfway.x, halfway.y))).toBe(true);
	expect(amber(await pixelAt(page, before.x, before.y))).toBe(false);
});

test('a drag of a shape the browser cancels leaves it, its handles and its links where it was, and nothing to save', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	await openHolding(
		page,
		() => [
			shape({ id: 'k', shape_type: 'bbox', x: 20, y: 70, width: 20, height: 20, label: 'figure' }),
			shape({
				id: 'v',
				shape_type: 'bbox',
				x: 120,
				y: 70,
				width: 20,
				height: 20,
				label: 'caption',
			}),
		],
		[{ name: 'caption_of', from_shape: 'k', to_shape: 'v' }],
	);
	await fitted(page);
	const view = { zoom: 2, panX: 0.3, panY: 0.2 };
	const at = await stageView(page, view);
	await stageAlone(page);
	const pixel = (x: number, y: number) => ({
		x: Math.round(at.x) + Math.floor(view.panX + x * view.zoom),
		y: Math.round(at.y) + Math.floor(view.panY + y * view.zoom),
	});
	const amber = ([r, g, b]: Rgb) => r > 200 && g > 120 && g < 200 && b < 90;
	const surface = page.getByTestId('image-stage-pointer');
	// Each press's pointer, read before the canvas takes the press.
	await page.evaluate(() =>
		addEventListener(
			'pointerdown',
			(e) => Object.assign(globalThis, { __pressed: (e as PointerEvent).pointerId }),
			true,
		),
	);
	// The key chosen, then dragged 30 units up by its middle, and the browser takes the pointer before the release.
	const from = pixel(30, 80);
	const to = pixel(30, 50);
	await page.mouse.click(from.x, from.y);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await surface.evaluate((el) => {
		const pressed = (globalThis as unknown as { __pressed: number }).__pressed;
		el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: pressed }));
	});
	await page.mouse.up();
	await page.mouse.move(0, 0);
	// The line runs where it ran, at y 80, and not where the drag had it.
	const stored = pixel(80, 80);
	const dragged = pixel(80, 65);
	await expect.poll(async () => amber(await pixelAt(page, stored.x, stored.y))).toBe(true);
	expect(amber(await pixelAt(page, dragged.x, dragged.y))).toBe(false);
	await expect(page.getByTestId('canvas-save').filter({ hasText: 'Unsaved' })).toHaveCount(0);
	// The handles are on the box where it is: a drag by its middle there moves it 10 down, the one move saved.
	const lower = pixel(30, 90);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(lower.x, lower.y, { steps: 4 });
	await page.mouse.up();
	const save = saved(page);
	await page.keyboard.press('Control+s');
	const body = (await save).postDataJSON() as SaveBody;
	expect(body.geometry.map((g) => [g.id, Math.round(g.y)])).toEqual([['k', 80]]);
});

test('a dragged shape’s name chip follows it while it is dragged, and goes back with it when the browser cancels the drag', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openHolding(page, () => [
		shape({ id: 'k', shape_type: 'bbox', x: 40, y: 80, width: 90, height: 50, label: 'figure' }),
	]);
	const chip = page.getByTestId('name-chip').filter({ hasText: 'figure' });
	const chipAt = async () => {
		const box = await chip.boundingBox();
		if (!box) throw new Error('the figure has no name chip');
		return { x: box.x, y: box.y };
	};
	const from = await onScreen(page, { x: 85, y: 105 });
	const to = await onScreen(page, { x: 105, y: 135 });
	await page.mouse.click(from.x, from.y);
	await expect(chip).toHaveCount(1);
	const before = await chipAt();
	// The press's pointer, read before the canvas takes the press.
	await page.evaluate(() =>
		addEventListener(
			'pointerdown',
			(e) => Object.assign(globalThis, { __pressed: (e as PointerEvent).pointerId }),
			true,
		),
	);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	// Held: the chip is over the box where the pointer has it.
	await expect
		.poll(async () => {
			const now = await chipAt();
			return [
				Math.round(now.x - before.x - (to.x - from.x)),
				Math.round(now.y - before.y - (to.y - from.y)),
			];
		})
		.toEqual([0, 0]);
	// The view zoomed while it is held: the chips are chosen again for the new view, and the dragged box's is over it
	// where the pointer has it, not where it was. A chip sits a fixed number of CSS pixels from its box's corner.
	const corner = await onScreen(page, { x: 40, y: 80 });
	const offset = { x: before.x - corner.x, y: before.y - corner.y };
	const view = { zoom: 3, panX: -30, panY: -120 };
	await page.evaluate(
		(v) =>
			(
				globalThis as unknown as { __workbenchStageView: (v: unknown) => number }
			).__workbenchStageView(v),
		view,
	);
	const picture = await page.getByTestId('image-stage-picture').boundingBox();
	if (!picture) throw new Error('the picture has no box');
	const chipOver = (x: number, y: number) => [
		Math.round(picture.x + view.panX + x * view.zoom + offset.x),
		Math.round(picture.y + view.panY + y * view.zoom + offset.y),
	];
	const roundedChip = async () => {
		await runIdle(page);
		const now = await chipAt();
		return [Math.round(now.x), Math.round(now.y)];
	};
	await expect.poll(roundedChip).toEqual(chipOver(60, 110));
	// The browser takes the pointer: the box, and its chip, are where they were.
	await page.getByTestId('image-stage-pointer').evaluate((el) => {
		const pressed = (globalThis as unknown as { __pressed: number }).__pressed;
		el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: pressed }));
	});
	await page.mouse.up();
	await expect.poll(roundedChip).toEqual(chipOver(40, 80));
});

test('the corner-snapping tool given up lets go of the corner it was snapped to', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// A dark square on white: its four corners are the picture's corners to snap to.
	const inside = (v: number) => v >= 40 && v < 120;
	await servePicture(
		page,
		png(SIZE, SIZE, (x, y) => (inside(x) && inside(y) ? [20, 20, 20] : [255, 255, 255])),
	);
	await openHolding(page, () => []);
	await fitted(page);
	const view = { zoom: 2, panX: 0, panY: 0 };
	const at = await stageView(page, view);
	const magnetic = page.getByRole('button', { name: 'Magnetic (corner-snap)' });
	await page.keyboard.press('m');
	await expect(magnetic).toHaveAttribute('data-cvready', 'true');
	await page.mouse.move(at.x + 41 * view.zoom, at.y + 41 * view.zoom, { steps: 3 });
	await expect(magnetic).toHaveAttribute('data-snapped', 'true');
	await page.keyboard.press('Escape');
	await expect(magnetic).toHaveAttribute('data-snapped', 'false');
});

/** How far a pixel is from the white picture. */
const tint = (rgb: Rgb): number => 255 - Math.min(...rgb);

test('each tool draws its preview on the stage while its gesture runs and leaves none when it is given up, and each editor draws its handles and the shape it drags, the place it left dimmed', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	// A box and a turned square, on the right; the tools draw on the bare left.
	const DIAMOND = [130, 20, 150, 40, 130, 60, 110, 40];
	await openHolding(page, () => [
		shape({
			id: 'box',
			shape_type: 'bbox',
			x: 110,
			y: 100,
			width: 40,
			height: 40,
			label: 'figure',
		}),
		shape({
			id: 'diamond',
			shape_type: 'polygon',
			x: 110,
			y: 20,
			width: 40,
			height: 40,
			polygon: DIAMOND,
			label: 'figure',
		}),
	]);
	await fitted(page);
	const view = { zoom: 2, panX: 0.3, panY: 0.2 };
	const at = await stageView(page, view);
	// The name chips and the keyboard's cursor, drawn over the stage by the page, are not the stage's.
	await page.getByTestId('name-chips').evaluate((el) => ((el as HTMLElement).style.opacity = '0'));
	await page.addStyleTag({ content: '[data-testid="canvas-cursor"] { visibility: hidden; }' });
	/** The page point an image point is drawn at. */
	const point = (x: number, y: number) => ({
		x: Math.round(at.x) + Math.floor(view.panX + x * view.zoom),
		y: Math.round(at.y) + Math.floor(view.panY + y * view.zoom),
	});
	const colourAt = async (x: number, y: number) => {
		const p = point(x, y);
		return pixelAt(page, p.x, p.y);
	};
	/** How many pixels of the bare left of the picture (image x 5 to 95) carry a tool's colour. */
	const drawnLeft = async () => {
		const from = point(5, 5);
		const to = point(95, 155);
		const all = await pixelsIn(page, {
			x: from.x,
			y: from.y,
			width: to.x - from.x,
			height: to.y - from.y,
		});
		return all.filter((rgb) => tint(rgb) > 20).length;
	};
	const move = async (x: number, y: number) => {
		const p = point(x, y);
		await page.mouse.move(p.x, p.y, { steps: 3 });
	};
	expect(await drawnLeft()).toBe(0);

	// The tools that draw while the button is held: a press, a stroke, the preview read, Escape and the release.
	const held: [string, string, [number, number][]][] = [
		[
			'rectangle',
			'b',
			[
				[20, 20],
				[60, 60],
			],
		],
		[
			'line',
			'n',
			[
				[20, 20],
				[60, 60],
			],
		],
		[
			'pencil',
			'f',
			[
				[20, 20],
				[60, 20],
				[60, 60],
				[20, 60],
			],
		],
		[
			'lasso',
			'l',
			[
				[20, 20],
				[60, 20],
				[60, 60],
				[20, 60],
			],
		],
		[
			'brush',
			'u',
			[
				[20, 20],
				[60, 60],
			],
		],
	];
	for (const [name, key, [start, ...path]] of held) {
		await page.keyboard.press(key);
		await move(...start!);
		await page.mouse.down();
		for (const [x, y] of path) await move(x, y);
		await expect.poll(drawnLeft, { message: name }).toBeGreaterThan(40);
		await page.keyboard.press('Escape');
		await page.mouse.up();
		await expect.poll(drawnLeft, { message: `${name} given up` }).toBe(0);
	}
	// The point tool's preview follows the pointer.
	await page.keyboard.press('d');
	await move(40, 40);
	await expect.poll(drawnLeft, { message: 'point' }).toBeGreaterThan(10);
	await page.keyboard.press('Escape');
	await expect.poll(drawnLeft, { message: 'point given up' }).toBe(0);
	// The polygon and the corner-snapping tool: clicks place vertices, the pointer draws on to the cursor.
	for (const [name, key] of [
		['polygon', 'g'],
		['magnetic', 'm'],
	]) {
		await page.keyboard.press(key!);
		for (const [x, y] of [
			[20, 20],
			[60, 20],
		]) {
			await move(x!, y!);
			await page.mouse.down();
			await page.mouse.up();
		}
		await move(60, 60);
		await expect.poll(drawnLeft, { message: name }).toBeGreaterThan(40);
		await page.keyboard.press('Escape');
		await expect.poll(drawnLeft, { message: `${name} given up` }).toBe(0);
	}

	// The box's editor: a handle under the pointer is filled in its hover colour.
	const HOVER: Rgb = [0x25, 0x63, 0xeb];
	await page.keyboard.press('v');
	/** The box's right edge between its handles, drawn as it is before it is chosen. */
	const plain = await colourAt(150, 110);
	const middle = point(130, 120);
	await page.mouse.click(middle.x, middle.y);
	await move(110, 100);
	await expect.poll(async () => near(await colourAt(110, 100), HOVER, 12)).toBe(true);
	// Dragged by its middle 40 units left: the editor's outline where the pointer has it, and the place it left dimmed,
	// at under half the tint of the shape drawn as it is. Read between the handles, which are white inside.
	await move(130, 120);
	await page.mouse.down();
	await move(90, 120);
	await expect.poll(async () => tint(await colourAt(70, 110))).toBeGreaterThan(150);
	const left = await colourAt(150, 110);
	expect(tint(left)).toBeGreaterThan(0);
	expect(tint(left)).toBeLessThan(tint(plain) / 2);
	await page.mouse.up();
	await page.mouse.move(0, 0);
	// Released: the box at its new place, and nothing where it was.
	await expect.poll(async () => tint(await colourAt(150, 110))).toBe(0);
	expect(tint(await colourAt(70, 110))).toBeGreaterThan(150);

	// The turned square's editor: a vertex under the pointer is a larger circle in the hover colour.
	await page.keyboard.press('Escape');
	const square = point(130, 40);
	await page.mouse.click(square.x, square.y);
	await move(150, 40);
	await expect.poll(async () => near(await colourAt(150, 40), HOVER, 12)).toBe(true);
	await move(110, 40);
	await expect.poll(async () => near(await colourAt(110, 40), HOVER, 12)).toBe(true);
	expect(near(await colourAt(150, 40), HOVER, 12)).toBe(false);
});

test('a shape that crosses itself is filled in each of its lobes, whether the item holds it, the pencil is drawing it or has drawn it, and a press in either lobe selects it', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	// A figure eight lying on its side, 40 across, on the right; the pencil draws the same one on the left.
	const eight = (left: number): [number, number][] => [
		[left, 20],
		[left + 40, 60],
		[left + 40, 20],
		[left, 60],
	];
	await openHolding(page, () => [
		shape({
			id: 'held',
			shape_type: 'polygon',
			x: 100,
			y: 20,
			width: 40,
			height: 40,
			polygon: eight(100).flat(),
			label: 'figure',
		}),
	]);
	await fitted(page);
	const view = { zoom: 2, panX: 0.3, panY: 0.2 };
	const at = await stageView(page, view);
	await stageAlone(page);
	await page.addStyleTag({ content: '[data-testid="canvas-cursor"] { visibility: hidden; }' });
	/** The page point an image point is drawn at. */
	const point = (x: number, y: number) => ({
		x: Math.round(at.x) + Math.floor(view.panX + x * view.zoom),
		y: Math.round(at.y) + Math.floor(view.panY + y * view.zoom),
	});
	/** Whether each lobe of the figure eight from `left` is filled, then the gaps above and below where it crosses. */
	const filled = (left: number) =>
		Promise.all(
			[
				[6, 20],
				[34, 20],
				[20, 6],
				[20, 34],
			].map(async ([x, y]) => {
				const p = point(left + x!, 20 + y!);
				return tint(await pixelAt(page, p.x, p.y)) > 4;
			}),
		);
	const LOBES = [true, true, false, false];
	await expect.poll(() => filled(100), { message: 'held' }).toEqual(LOBES);

	await page.keyboard.press('f');
	const [start, ...path] = eight(20).map(([x, y]) => point(x, y));
	await page.mouse.move(start!.x, start!.y);
	await page.mouse.down();
	for (const p of path) await page.mouse.move(p.x, p.y, { steps: 3 });
	await expect.poll(() => filled(20), { message: 'being drawn' }).toEqual(LOBES);
	await page.mouse.up();
	await page.getByTestId('class-picker').getByRole('option').first().click();
	await page.keyboard.press('v');
	await page.keyboard.press('Escape');
	await page.mouse.move(0, 0);
	const detail = page.getByTestId('annotation-detail');
	await expect(detail).toHaveCount(0);
	await expect.poll(() => filled(20), { message: 'drawn' }).toEqual(LOBES);
	await runIdle(page);
	await expect.poll(() => filled(20), { message: 'folded into the rest' }).toEqual(LOBES);

	for (const [x, y, selects] of [
		[26, 40, 1],
		[54, 40, 1],
		[40, 26, 0],
	] as const) {
		const p = point(x, y);
		await page.mouse.click(p.x, p.y);
		await expect(detail, `${x}, ${y}`).toHaveCount(selects);
		await page.keyboard.press('Escape');
		await expect(detail).toHaveCount(0);
	}
});

test('a handle is the same size on screen at zoom 0.2, 1 and 8', async ({ page, context }) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	await openHolding(page, () => [
		shape({
			id: 'box',
			shape_type: 'bbox',
			x: 20,
			y: 20,
			width: 120,
			height: 120,
			label: 'figure',
		}),
	]);
	await fitted(page);
	await page.getByTestId('name-chips').evaluate((el) => ((el as HTMLElement).style.opacity = '0'));
	await page.addStyleTag({ content: '[data-testid="canvas-cursor"] { visibility: hidden; }' });
	const HOVER: Rgb = [0x25, 0x63, 0xeb];
	const sizes: number[] = [];
	for (const zoom of [0.2, 1, 8]) {
		// The box's top left corner at the same place on screen, 60 CSS pixels into the picture's canvas.
		const view = { zoom, panX: 60 - 20 * zoom, panY: 60 - 20 * zoom };
		const at = await stageView(page, view);
		const corner = { x: Math.round(at.x) + 60, y: Math.round(at.y) + 60 };
		await page.mouse.click(Math.round(at.x) + 60 + 4, Math.round(at.y) + 60 + 4);
		await page.mouse.move(corner.x, corner.y);
		const hovered = async () =>
			(await pixelsIn(page, { x: corner.x - 10, y: corner.y - 10, width: 20, height: 20 })).filter(
				(rgb) => near(rgb, HOVER, 12),
			).length;
		await expect.poll(hovered, { message: `zoom ${zoom}` }).toBeGreaterThan(4);
		sizes.push(await hovered());
		await page.keyboard.press('Escape');
	}
	// The hovered handle's inside: 5.6 CSS pixels a side less its outline, at every zoom.
	expect(Math.max(...sizes) - Math.min(...sizes), sizes.join(', ')).toBeLessThanOrEqual(4);
	expect(Math.max(...sizes)).toBeLessThan(40);
});

test('a model’s proposal is drawn with a thinner, lighter outline than an accepted shape of its class, with no dashes, and keeps 3:1 against a white picture and a black one', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const accepted = { x: 20, y: 20, width: 50, height: 50 };
	const proposed = { x: 90, y: 20, width: 50, height: 50 };
	await openHolding(page, () => [
		shape({ id: 'a', shape_type: 'bbox', ...accepted, label: 'figure' }),
		shape({
			id: 'm',
			shape_type: 'bbox',
			...proposed,
			label: 'figure',
			status: 'prediction',
			source: 'model:stand-in-detector',
			model_version: '1',
			confidence: 0.8,
		}),
	]);
	/** WCAG's relative luminance of an sRGB pixel, and the contrast of two. */
	const luminance = (rgb: Rgb) => {
		const [r, g, b] = rgb.map((c) => {
			const v = c / 255;
			return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
		}) as Rgb;
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const contrast = (a: Rgb, b: Rgb) => {
		const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
		return (hi + 0.05) / (lo + 0.05);
	};
	/** On a picture all `ground`: a column down through the middle of each box's top edge, and the row along it where
	 *  that column stands out most, each pixel as its contrast with the ground. */
	const readOn = async (ground: Rgb) => {
		await servePicture(
			page,
			png(SIZE, SIZE, () => ground),
		);
		await page.reload();
		await ready(page);
		await fitted(page);
		await stageAlone(page);
		// Each box's top edge 0.2 of a pixel below a pixel's top: 2 pixels of stroke cover two rows, a proposal's 1.2 one.
		const view = { zoom: 2, panX: 10, panY: 10.2 - 20 * 2 };
		const at = await stageView(page, view);
		const top = Math.round(at.y) + 10;
		await page.mouse.move(0, 0);
		const read = async (box: { x: number; width: number }) => {
			const x = Math.round(at.x + view.panX + (box.x + box.width / 2) * view.zoom);
			const down = (await pixelsIn(page, { x, y: top - 4, width: 1, height: 8 })).map((rgb) =>
				contrast(rgb, ground),
			);
			const most = Math.max(...down);
			const row = top - 4 + down.indexOf(most);
			const along = (await pixelsIn(page, { x: x - 40, y: row, width: 80, height: 1 })).map((rgb) =>
				contrast(rgb, ground),
			);
			return { down, along, most };
		};
		await expect.poll(async () => (await read(accepted)).most).toBeGreaterThan(2);
		return { a: await read(accepted), m: await read(proposed) };
	};
	// The rows of a stroke: past half its own strongest, so a box's 8 % fill under it is not counted.
	const rows = ({ down, most }: { down: number[]; most: number }) =>
		down.filter((v) => v > 1 + (most - 1) / 2).length;

	const white = await readOn([255, 255, 255]);
	const black = await readOn([0, 0, 0]);
	// On white the proposal reads by its dark halo, on black by its own lightened colour.
	expect({ white: white.m.most >= 3, black: black.m.most >= 3 }).toEqual({
		white: true,
		black: true,
	});
	// On black, where the halo is not seen: the proposal's own outline is one row to the accepted one's two, and its
	// colour lighter, so it stands further from the black.
	expect({ accepted: rows(black.a), proposed: rows(black.m) }).toEqual({
		accepted: 2,
		proposed: 1,
	});
	expect(black.m.most).toBeGreaterThan(black.a.most);
	// Along the edge every pixel stands out as much: no dashes, on either picture.
	for (const { m } of [white, black]) expect(m.along.every((v) => v >= 3)).toBe(true);
});

test('an edited shape is drawn above the others until the app is idle, and then back in its place, under the smaller shapes drawn after it', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	// Drawn largest first: the figure under the caption, whose top edge crosses the figure's right edge.
	await openHolding(page, () => [
		shape({ id: 'f', shape_type: 'bbox', x: 20, y: 20, width: 80, height: 80, label: 'figure' }),
		shape({ id: 'c', shape_type: 'bbox', x: 90, y: 90, width: 40, height: 40, label: 'caption' }),
	]);
	await fitted(page);
	const view = { zoom: 2, panX: 0.3, panY: 0.2 };
	const at = await stageView(page, view);
	await stageAlone(page);
	/** The page pixel an image point is drawn in. */
	const pixel = (x: number, y: number) => ({
		x: Math.round(at.x) + Math.floor(view.panX + x * view.zoom),
		y: Math.round(at.y) + Math.floor(view.panY + y * view.zoom),
	});
	const colourAt = async (x: number, y: number) => {
		const p = pixel(x, y);
		return pixelAt(page, p.x, p.y);
	};
	const nearer = (rgb: Rgb, a: Rgb, b: Rgb) =>
		rgb.reduce((d, c, i) => d + Math.abs(c - a[i]!), 0) <
		rgb.reduce((d, c, i) => d + Math.abs(c - b[i]!), 0);
	// Where the edges cross, the caption's translucent outline is over the figure's.
	await expect.poll(async () => 255 - Math.min(...(await colourAt(130, 110)))).toBeGreaterThan(100);
	const caption = await colourAt(130, 110);
	const figureEdge = await colourAt(20, 60);
	await expect.poll(async () => nearer(await colourAt(100, 90), caption, figureEdge)).toBe(true);

	// The figure moved 4 units right and down: its right edge crosses the caption's top edge at (104, 90).
	await page.evaluate(() =>
		(
			globalThis as unknown as { __workbenchHoldFolds: (hold: boolean) => void }
		).__workbenchHoldFolds(true),
	);
	const from = pixel(40, 40);
	const to = pixel(44, 44);
	await page.mouse.click(from.x, from.y);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.mouse.up();
	await page.mouse.move(0, 0);
	// Unselected, so the figure is drawn in its own colour, not the highlight's.
	await page.keyboard.press('Escape');
	await expect
		.poll(async () => 255 - Math.min(...(await colourAt(24, 60))), {
			message: 'the figure’s edge is not drawn where it moved',
		})
		.toBeGreaterThan(100);
	const figure = await colourAt(24, 60);
	await expect.poll(async () => nearer(await colourAt(104, 90), figure, caption)).toBe(true);

	// Idle: the figure is folded back under the caption.
	await page.evaluate(() =>
		(
			globalThis as unknown as { __workbenchHoldFolds: (hold: boolean) => void }
		).__workbenchHoldFolds(false),
	);
	await expect.poll(async () => nearer(await colourAt(104, 90), caption, figure)).toBe(true);
	await expect.poll(() => colourAt(24, 60)).toEqual(figure);
});

test('a lost GPU device brings the shapes back on a new one, with no reload', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// The test loses the app's device with `destroy()`.
	await page.addInitScript(() => {
		const devices: GPUDevice[] = [];
		const hook = { devices, lose: () => devices.at(-1)?.destroy() };
		(window as unknown as { __gpu: typeof hook }).__gpu = hook;
		const requestDevice = GPUAdapter.prototype.requestDevice;
		GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, descriptor) {
			const device = await requestDevice.call(this, descriptor);
			devices.push(device);
			return device;
		};
	});
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	await openHolding(page, () => [
		shape({ id: 'f', shape_type: 'bbox', x: 20, y: 20, width: 80, height: 80, label: 'figure' }),
	]);
	await fitted(page);
	const view = { zoom: 2, panX: 0.3, panY: 0.2 };
	const at = await stageView(page, view);
	await stageAlone(page);
	// The box's left edge, and a pixel inside it.
	const edge = { x: Math.round(at.x) + 40, y: Math.round(at.y) + 120 };
	const stroke = await pixelAt(page, edge.x, edge.y);
	expect(255 - Math.min(...stroke)).toBeGreaterThan(100);
	await page.evaluate(() => Object.assign(window, { __sameDocument: true }));

	await page.evaluate(() => (window as unknown as { __gpu: { lose: () => void } }).__gpu.lose());
	const devices = () =>
		page.evaluate(
			() => (window as unknown as { __gpu: { devices: unknown[] } }).__gpu.devices.length,
		);
	await expect.poll(devices).toBe(2);
	// The view is kept: the stroke is where it was, drawn on the new device.
	await stageView(page, view);
	await expect.poll(() => pixelAt(page, edge.x, edge.y)).toEqual(stroke);
	expect(
		await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument),
	).toBe(true);
});

test('a GPU device that fails to start leaves the canvas saying so beside Try again, which draws it on the device that comes', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// While `refuse` is set every ask for a device fails, as when the GPU process is restarting: the ask the app makes as
	// it starts, and the canvas's own.
	await page.addInitScript(() => {
		const hook = { refuse: true, asked: 0 };
		(window as unknown as { __gpu: typeof hook }).__gpu = hook;
		const requestDevice = GPUAdapter.prototype.requestDevice;
		GPUAdapter.prototype.requestDevice = function (this: GPUAdapter, descriptor) {
			hook.asked += 1;
			return hook.refuse
				? Promise.reject(new DOMException('the GPU process is restarting', 'OperationError'))
				: requestDevice.call(this, descriptor);
		};
	});
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	await page.goto('/projects/pages/tasks/pages-t1');
	const refused = page.getByTestId('image-stage-refused');
	// What happened, said as such: the browser has WebGPU, and this start of a device failed.
	await expect(refused).toContainText(
		'The browser could not start its graphics (the GPU process is restarting)',
	);
	await expect(refused).not.toContainText('WebGPU is required');
	await expect(
		page.getByRole('status').filter({ hasText: 'could not start its graphics' }),
	).toHaveCount(1);
	const retry = refused.getByRole('button', { name: 'Try again' });
	await expect(retry).toBeVisible();
	// The stage's own refusal: the item is not said to have failed to load.
	await expect(page.getByTestId('canvas-failure')).toHaveCount(0);
	await expect(page.getByTestId('canvas-region')).toHaveAttribute('data-ready', 'false');

	await page.evaluate(() => {
		(window as unknown as { __gpu: { refuse: boolean } }).__gpu.refuse = false;
	});
	await retry.click();
	await ready(page);
	await expect(refused).toHaveCount(0);
	await expect(page.getByTestId('annotate-count')).toContainText('2 annotations');
	await expect(page.getByTestId('image-stage')).toHaveAttribute('data-natural', `${SIZE}x${SIZE}`);
	// The figure's box is drawn over the white picture: its fill tints what is inside it.
	await stageAlone(page);
	const at = await onScreen(page, FIGURE);
	await expect
		.poll(async () => Math.min(...(await pixelAt(page, Math.round(at.x), Math.round(at.y)))))
		.toBeLessThan(255);
});

/** The item's rows as the stress item at 5,000 shapes is mixed (`scripts/readings/stress_items.py`): 55 % boxes, 30 % polygons
 *  (one in twenty of a few hundred points) and 15 % masks, `proposals` of the boxes a model's proposals; inside the
 *  picture's left 100 units, the rest of it left free. */
function stressRows(count: number, proposals: number): Row[] {
	let seed = 7;
	const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
	const rows: Row[] = [];
	for (let i = 0; i < count; i += 1) {
		const x = next() * 80;
		const y = next() * 140;
		const w = 2 + next() * 18;
		const h = 2 + next() * 18;
		const kind = i % 20;
		if (kind < 11) {
			const proposal = i < proposals * 20 && kind === 0;
			rows.push(
				shape({
					id: `s${i}`,
					shape_type: 'bbox',
					x,
					y,
					width: w,
					height: h,
					label: i % 2 ? 'figure' : 'caption',
					...(proposal
						? {
								status: 'prediction',
								source: 'model:stand-in-detector',
								model_version: '1',
								confidence: 0.5,
							}
						: {}),
				}),
			);
		} else if (kind < 17) {
			const points = kind === 11 && i % 100 < 20 ? 300 : 6 + (i % 7);
			const polygon: number[] = [];
			for (let k = 0; k < points; k += 1) {
				const t = (k / points) * 2 * Math.PI;
				polygon.push(x + w / 2 + (Math.cos(t) * w) / 2, y + h / 2 + (Math.sin(t) * h) / 2);
			}
			rows.push(
				shape({
					id: `s${i}`,
					shape_type: 'polygon',
					x,
					y,
					width: w,
					height: h,
					polygon,
					label: 'figure',
				}),
			);
		} else
			rows.push(
				shape({
					id: `s${i}`,
					shape_type: 'mask',
					x,
					y,
					width: w,
					height: h,
					label: 'caption',
					mask: '312',
					mask_height: 2,
					mask_width: 3,
				}),
			);
	}
	return rows;
}

test('at 5,000 shapes the opening uploads the shapes in at most 6 writes and draws each batch as one draw of 6 vertices a record, and its 750 masks in at most 2 texture writes to one 4 MiB page and one draw; a pan uploads none; keeping proposals uploads 8 bytes a row, and hovering and selecting a shape 8 bytes each; grouping them by a column uploads none, and a colour for a layer 8 bytes a row of it; a drag-end edit and a drawn box upload under 4 KB and no mask again, and read their own rows and not the table, grouped by a column read apart too, the idle choice of the chips in view apart; a save’s reread keeps every mask on its page', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// Every write into a storage buffer (the shapes' records, the style table and the mask records are the stage's only
	// ones), every texture upload, those into the mask atlas (its `r8unorm` pages) apart, the atlas's bytes, and every
	// draw, on any device of the page.
	await page.addInitScript(() => {
		const seen = {
			storageCalls: 0,
			storageBytes: 0,
			draftWrites: [] as number[],
			textures: 0,
			maskWrites: 0,
			atlasBytes: 0,
			draws: [] as [number, number][],
		};
		(window as unknown as { __seen: typeof seen }).__seen = seen;
		const create = GPUDevice.prototype.createTexture;
		GPUDevice.prototype.createTexture = function (
			this: GPUDevice,
			descriptor: GPUTextureDescriptor,
		) {
			const texture = create.call(this, descriptor);
			if (texture.format === 'r8unorm')
				seen.atlasBytes = texture.width * texture.height * texture.depthOrArrayLayers;
			return texture;
		};
		const write = GPUQueue.prototype.writeBuffer;
		GPUQueue.prototype.writeBuffer = function (
			this: GPUQueue,
			buffer: GPUBuffer,
			offset: number,
			data: BufferSource,
			dataOffset?: number,
			size?: number,
		) {
			const bytes = size ?? data.byteLength - (dataOffset ?? 0);
			// The tools' previews and the editors' handles (`edit/draft-layer.ts` of `@workbench/image`), apart from the shapes'.
			if (buffer.label === 'draft records') seen.draftWrites.push(bytes);
			else if (buffer.usage & GPUBufferUsage.STORAGE) {
				seen.storageCalls += 1;
				seen.storageBytes += bytes;
			}
			return write.call(this, buffer, offset, data as never, dataOffset, size);
		} as typeof write;
		for (const name of ['writeTexture', 'copyExternalImageToTexture'] as const) {
			const original = GPUQueue.prototype[name] as (...args: unknown[]) => unknown;
			Object.assign(GPUQueue.prototype, {
				[name](this: GPUQueue, ...args: unknown[]) {
					const into = (args[name === 'writeTexture' ? 0 : 1] as GPUTexelCopyTextureInfo).texture;
					if (into.format === 'r8unorm') seen.maskWrites += 1;
					else seen.textures += 1;
					return original.apply(this, args);
				},
			});
		}
		const draw = GPURenderPassEncoder.prototype.draw;
		GPURenderPassEncoder.prototype.draw = function (
			this: GPURenderPassEncoder,
			vertices: number,
			instances?: number,
			...rest: number[]
		) {
			seen.draws.push([vertices, instances ?? 1]);
			return draw.call(this, vertices, instances, ...rest);
		};
	});
	type Seen = {
		storageCalls: number;
		storageBytes: number;
		draftWrites: number[];
		textures: number;
		maskWrites: number;
		atlasBytes: number;
		draws: [number, number][];
	};
	// With the rows the canvas reads to bring what it shows up to date, its layers and its panels (`@workbench/image/rows-read`).
	const rowsRead = () =>
		page.evaluate(() =>
			(globalThis as unknown as { __workbenchRowsRead: () => number }).__workbenchRowsRead(),
		);
	let readBefore = 0;
	const seen = async () => ({
		...(await page.evaluate(() => (window as unknown as { __seen: Seen }).__seen)),
		rows: (await rowsRead()) - readBefore,
	});
	const reset = async () => {
		readBefore = await rowsRead();
		await page.evaluate(() => {
			const s = (window as unknown as { __seen: Seen }).__seen;
			Object.assign(s, {
				storageCalls: 0,
				storageBytes: 0,
				draftWrites: [],
				textures: 0,
				maskWrites: 0,
				draws: [],
			});
		});
	};
	/** What an edit may read: its own rows, a few times over as a drag moves, and never the table's 5,000. */
	const OWN_ROWS = 64;
	const PROPOSALS = 7;
	const rows = [
		...stressRows(5000, PROPOSALS),
		shape({
			id: 'target',
			shape_type: 'bbox',
			x: 115,
			y: 115,
			width: 30,
			height: 30,
			label: 'figure',
		}),
	];
	await openHolding(page, () => rows);
	await expect(page.getByTestId('annotate-count')).toContainText(
		`${rows.length.toLocaleString('en')} annotations`,
	);
	await fitted(page);
	// Records: a box one, a polygon one a point (its closing segment included), a mask none.
	const records = rows.reduce(
		(n, row) =>
			n +
			(row.shape_type === 'bbox'
				? 1
				: row.shape_type === 'polygon'
					? (row.polygon as number[]).length / 2
					: 0),
		0,
	);
	const masks = rows.filter((row) => row.shape_type === 'mask').length;
	await expect.poll(async () => (await seen()).draws.some(([v]) => v === 6 * records)).toBe(true);
	const outlined = await seen();
	expect(outlined.storageCalls).toBeLessThanOrEqual(6);
	expect(outlined.draws.filter(([v]) => v === 6 * records)).toEqual(
		outlined.draws.filter(([v]) => v === 6 * records).map(() => [6 * records, 1]),
	);
	// The masks, painted by a worker, arrive a frame or more later: one draw of all of them, from one page.
	await expect.poll(async () => (await seen()).draws.some(([v]) => v === 6 * masks)).toBe(true);
	const opened = await seen();
	expect(opened.maskWrites).toBeGreaterThan(0);
	expect(opened.maskWrites).toBeLessThanOrEqual(2);
	expect(opened.atlasBytes).toBeLessThanOrEqual(4 * 2 ** 20);
	const maskDraws = opened.draws.filter(([v]) => v === 6 * masks);
	expect(maskDraws).toEqual(maskDraws.map(() => [6 * masks, 1]));
	// The masks' records: one write of 32 bytes a mask, beside the shapes' at most 6.
	expect(opened.storageCalls).toBeLessThanOrEqual(7);

	// A pan and a zoom: frames drawn, nothing uploaded.
	await reset();
	await stageView(page, { zoom: 2, panX: 10, panY: 10 });
	await stageView(page, { zoom: 3, panX: -40, panY: -20 });
	await expect
		.poll(async () => (await seen()).draws.filter(([v]) => v === 6 * records).length)
		.toBeGreaterThan(1);
	expect((await seen()).storageCalls).toBe(0);
	expect((await seen()).maskWrites).toBe(0);

	// Keeping the proposals: their 8 bytes of style each.
	const view = { zoom: 2, panX: 0.3, panY: 0.2 };
	const at = await stageView(page, view);
	// The name chips the view moved are chosen when the app is idle, reading the rows in view: that read is the view's,
	// run now if it has not run, before what the next step reads is counted.
	await runIdle(page);
	/** The page point an image point is drawn at. */
	const point = (x: number, y: number) => ({
		x: at.x + view.panX + x * view.zoom,
		y: at.y + view.panY + y * view.zoom,
	});
	const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, { steps: 4 });
		await page.mouse.up();
	};
	await reset();
	await page.keyboard.press('Alt+a');
	await expect(page.getByTestId('shape-status')).not.toContainText('proposed');
	await expect.poll(async () => (await seen()).storageBytes).toBe(8 * PROPOSALS);
	expect((await seen()).rows).toBeLessThanOrEqual(OWN_ROWS);

	// The target dragged by its middle: its record into the delta and its row's style, no mask's picture again. What the
	// edit leaves to the app's next idle moment is held until the edit is read, then let run: the fold that puts it back
	// in its place, which packs the base again, and the name chips chosen again around the moved and selected shape,
	// which read the rows in view by design. The rows counted below are the edit's own, the idle work apart.
	const holdFolds = (hold: boolean) =>
		page.evaluate(
			(h) =>
				(
					globalThis as unknown as { __workbenchHoldFolds: (hold: boolean) => void }
				).__workbenchHoldFolds(h),
			hold,
		);
	await holdFolds(true);
	// Hovered, then selected: each 8 bytes of the target's style.
	const middle = point(130, 130);
	await reset();
	await page.mouse.move(middle.x, middle.y);
	await expect.poll(async () => (await seen()).storageBytes).toBe(8);
	await page.mouse.click(middle.x, middle.y);
	await expect.poll(async () => (await seen()).storageBytes).toBe(16);
	const selected = await seen();
	expect(selected.storageCalls).toBe(2);
	expect(selected.rows).toBeLessThanOrEqual(OWN_ROWS);
	// The box's editor: its outline and eight handles, 40 bytes a record of its draft, and no texture.
	await expect.poll(async () => (await seen()).draftWrites.length).toBeGreaterThan(0);
	expect((await seen()).draftWrites.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(9 * 40);
	expect((await seen()).textures).toBe(0);
	await reset();
	await drag(middle, point(135, 128));
	await expect.poll(async () => (await seen()).storageBytes).toBeGreaterThan(0);
	const dragged = await seen();
	expect(dragged.storageBytes).toBeLessThanOrEqual(4096);
	// Each frame of the drag writes its handles' records that moved, at most 2 KB, and a frame a pointer move at most:
	// four moves, the release, and the hover that ends it.
	expect(dragged.draftWrites.length).toBeGreaterThan(0);
	expect(dragged.draftWrites.length).toBeLessThanOrEqual(6);
	expect(Math.max(...dragged.draftWrites)).toBeLessThanOrEqual(2048);
	expect(dragged.textures).toBe(0);
	expect(dragged.maskWrites).toBe(0);
	expect(dragged.rows).toBeLessThanOrEqual(OWN_ROWS);
	await page.keyboard.press('Escape');
	await reset();
	await holdFolds(false);
	await expect.poll(async () => (await seen()).storageBytes).toBeGreaterThan(32 * (records - 1));
	await holdFolds(true);

	// Grouped by a column not read with the table, `status`: every shape keeps its class's colour, so none is uploaded.
	// Every one of them is kept: a colour for that layer writes each row's style, and paints no mask again.
	await reset();
	await page.getByLabel('Group annotations by column').click();
	await page.getByRole('option', { name: 'Status', exact: true }).click();
	const kept = page.getByRole('button', { name: 'Colour of layer kept' });
	await expect(kept).toBeVisible();
	await animationFrames(page, 2);
	expect((await seen()).storageBytes).toBe(0);
	await kept.click();
	await page.getByRole('textbox', { name: 'Hex' }).fill('#008000');
	await expect.poll(async () => (await seen()).storageBytes).toBe(8 * rows.length);
	expect((await seen()).maskWrites).toBe(0);
	await page.keyboard.press('Escape');

	// A box drawn: appended, so the masks read before are kept, and the group column is read for the row appended alone.
	await reset();
	await page.keyboard.press('b');
	await drag(point(110, 20), point(150, 60));
	await page.getByTestId('class-picker').getByRole('option').first().click();
	await expect(page.getByTestId('annotate-count')).toContainText(
		`${(rows.length + 1).toLocaleString('en')} annotations`,
	);
	await expect.poll(async () => (await seen()).storageBytes).toBeGreaterThan(0);
	const drawn = await seen();
	expect(drawn.storageBytes).toBeLessThanOrEqual(4096);
	expect(drawn.textures).toBe(0);
	expect(drawn.maskWrites).toBe(0);
	expect(drawn.rows).toBeLessThanOrEqual(OWN_ROWS);
	await holdFolds(false);

	// Saved, and the first shape gone from the item meanwhile: the rows read again are another table, each a row
	// earlier than it was. Every mask a row of it holds the same is kept where it is on its page, found by its shape's id: none is
	// painted or uploaded again, and they are still one draw.
	let sent: Row[] | null = null;
	await page.route(`**/api/annotator/api/annotations/${UNIT}?*`, async (route) => {
		const req = route.request();
		if (req.method() === 'POST') {
			sent = (req.postDataJSON() as { inserts: Row[] }).inserts;
			return route.fulfill({ json: { saved: sent.length, version: 2 } });
		}
		if (sent === null || req.url().includes('/versions')) return route.fallback();
		// Read as what changed since the revision held, or whole.
		const added = sent.map(shape);
		const body = new URL(req.url()).searchParams.has('since')
			? ipc(added, [], { deleted: JSON.stringify([rows[0]!.id]) })
			: ipc([...rows.slice(1), ...added], []);
		await route.fulfill({
			body: Buffer.from(body),
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '2',
			},
		});
	});
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByTestId('annotate-count')).toContainText(
		`${rows.length.toLocaleString('en')} annotations`,
	);
	await expect(page.getByTestId('canvas-save')).toHaveText('Saved');
	// Counted from the table read again alone: the view moved, so a frame draws that table, every one of its masks in
	// the one draw (none waits to be painted), and none was painted or uploaded again for it.
	await reset();
	await stageView(page, { zoom: 2, panX: 12, panY: 10 });
	await expect.poll(async () => (await seen()).draws.some(([v]) => v === 6 * masks)).toBe(true);
	await stageView(page, { zoom: 2, panX: 14, panY: 10 });
	await expect
		.poll(async () => (await seen()).draws.filter(([v]) => v === 6 * masks).length)
		.toBeGreaterThan(1);
	const reread = await seen();
	expect(reread.maskWrites).toBe(0);
	const rereadMasks = reread.draws.filter(([v]) => v === 6 * masks);
	expect(rereadMasks).toEqual(rereadMasks.map(() => [6 * masks, 1]));
});

test('at 5,000 shapes the annotation list draws only the entries in its view: scrolled, it shows the entries there and says where each is in the whole list; a shape selected on the canvas is scrolled into view; a drawn box is its last entry', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const rows = [
		...stressRows(5000, 7),
		shape({
			id: 'needle',
			shape_type: 'bbox',
			x: 115,
			y: 115,
			width: 30,
			height: 30,
			label: 'figure',
			text: 'the needle',
		}),
	];
	await openHolding(page, () => rows);
	await expect(page.getByTestId('annotate-count')).toContainText(
		`${rows.length.toLocaleString('en')} annotations`,
	);
	await fitted(page);
	const list = page.getByTestId('annotation-list').getByRole('list', { name: 'Annotations' });
	const entries = list.getByRole('listitem');
	/** As many entries as a view of the sidebar holds and a few more each side: never the item's thousands. */
	const DRAWN = 64;
	const drawnNow = async () => {
		const n = await entries.count();
		expect(n).toBeGreaterThan(0);
		expect(n).toBeLessThanOrEqual(DRAWN);
	};
	await drawnNow();
	await expect(entries.first()).toHaveAttribute('aria-setsize', String(rows.length));
	await expect(entries.first()).toHaveAttribute('aria-posinset', '1');
	/** The place in the whole list of the first entry in view. */
	const firstInView = () =>
		list.evaluate((ul) => {
			const top = ul.parentElement!.getBoundingClientRect().top;
			const seen = [...ul.querySelectorAll('li')].find(
				(li) => li.getBoundingClientRect().bottom > top + 1,
			);
			return Number(seen?.getAttribute('aria-posinset'));
		});

	// Halfway down: the entries there, and still only a view's worth.
	await list.evaluate((ul) => ul.parentElement!.scrollTo(0, ul.scrollHeight / 2));
	await expect.poll(firstInView).toBeGreaterThan(1500);
	expect(await firstInView()).toBeLessThan(3500);
	await drawnNow();
	// The end: the last entry, the needle, the item's own last row.
	await list.evaluate((ul) => ul.parentElement!.scrollTo(0, ul.scrollHeight));
	await expect(list.getByText('the needle')).toBeInViewport();
	await expect(entries.last()).toHaveAttribute('aria-posinset', String(rows.length));
	await drawnNow();

	// Back at the top, picking more than one keeps the list open; the needle chosen on the canvas is scrolled to.
	await list.evaluate((ul) => ul.parentElement!.scrollTo(0, 0));
	await expect.poll(firstInView).toBe(1);
	await expect(list.getByText('the needle')).toHaveCount(0);
	await entries
		.first()
		.getByRole('button')
		.click({ modifiers: ['Control'] });
	await clickImage(page, { x: 130, y: 130 });
	await expect(list.getByText('the needle')).toBeInViewport();
	await drawnNow();

	// A box drawn is the list's new last entry.
	await page.keyboard.press('Escape');
	await drawBox(page, { x: 110, y: 20 }, { x: 150, y: 60 });
	await expect(page.getByTestId('annotate-count')).toContainText(
		`${(rows.length + 1).toLocaleString('en')} annotations`,
	);
	const back = page.getByRole('button', { name: 'Back to list' });
	if (await back.isVisible()) await back.click();
	await list.evaluate((ul) => ul.parentElement!.scrollTo(0, ul.scrollHeight));
	await expect(entries.last()).toHaveAttribute('aria-posinset', String(rows.length + 1));
	await expect(entries.last()).toHaveAttribute('aria-setsize', String(rows.length + 1));
	await expect(entries.last()).not.toContainText('the needle');
	await drawnNow();
});

test('name chips: at most 256 on screen and none over another, one for a group of shapes, each selecting its row when clicked without taking the focus, and none for a shape too narrow to carry one', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// 400 boxes 13 units wide, each its own class, two of them one group, and a box 4 units wide.
	const rows: Row[] = [];
	for (let k = 0; k < 400; k += 1)
		rows.push(
			shape({
				id: `b${k}`,
				shape_type: 'bbox',
				x: 2 + (k % 20) * 8,
				y: 20 + Math.floor(k / 20) * 6,
				width: 13,
				height: 5,
				label: `k${k}`,
			}),
		);
	const part = (id: string, x: number) =>
		shape({ id, shape_type: 'bbox', x, y: 2, width: 13, height: 10, label: 'pair', group: 'g-1' });
	rows.push(part('left', 2), part('right', 140));
	rows.push(
		shape({ id: 'narrow', shape_type: 'bbox', x: 70, y: 2, width: 4, height: 4, label: 'narrow' }),
	);
	await openHolding(page, () => rows);
	await fitted(page);
	// At 5 CSS pixels a unit, every box is 65 pixels wide, 40 apart, and the narrow one 20.
	await stageView(page, { zoom: 5, panX: 0, panY: 0 });
	// The chips chosen for this view, not those of a view before it still waiting for an idle moment.
	await runIdle(page);
	const chips = page.getByTestId('name-chip');
	await expect(chips).toHaveCount(256);
	await expect(chips.filter({ hasText: /^pair$/ })).toHaveCount(1);
	await expect(chips.filter({ hasText: 'narrow' })).toHaveCount(0);
	await expectNoChipOverlaps(page);

	// Packed closer, at 4 pixels a unit, boxes 32 pixels apart: a chip wider than that, which would cover the one kept
	// before it, is left out.
	await stageView(page, { zoom: 4, panX: 0, panY: 0 });
	await runIdle(page);
	await expect.poll(() => chips.count()).toBeGreaterThan(0);
	await expectNoChipOverlaps(page);
	await stageView(page, { zoom: 5, panX: 0, panY: 0 });
	await runIdle(page);
	await expect(chips).toHaveCount(256);

	// The inspector names the row selected by its number in the table; a chip clicked takes no focus.
	const detail = page.getByTestId('annotation-detail');
	const chip = chips.filter({ hasText: /^k37$/ });
	await chip.click();
	await expect(detail).toContainText(/#38\b/);
	expect(
		await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null),
	).not.toBe('name-chip');
	await chips.filter({ hasText: /^pair$/ }).click();
	await expect(detail).toContainText(/#401\b/);
	// A drawing tool draws over a chip: the chips take no pointer then.
	await page.keyboard.press('b');
	await expect(chips.first()).toHaveCSS('pointer-events', 'none');
});

test('name chips are chosen for a new view while the page stays busy after a zoom, within the bound on the wait for an idle moment', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const rows: Row[] = Array.from({ length: 12 }, (_, k) =>
		shape({
			id: `b${k}`,
			shape_type: 'bbox',
			x: 2 + (k % 4) * 30,
			y: 20 + Math.floor(k / 4) * 20,
			width: 20,
			height: 8,
			label: `k${k}`,
		}),
	);
	await openHolding(page, () => rows);
	await fitted(page);
	// At a fifth of a CSS pixel a unit every box is 4 pixels wide: too narrow to carry a chip.
	await stageView(page, { zoom: 0.2, panX: 0, panY: 0 });
	await runIdle(page);
	const chips = page.getByTestId('name-chip');
	await expect(chips).toHaveCount(0);

	// Zoomed in, and from that same task on the page runs back-to-back tasks of 40 ms each for 2.5 s, leaving no idle
	// moment: the chips are chosen while it is still busy, and the page says whether they came then.
	await page.mouse.move(0, 0);
	await page.evaluate(() => {
		const state = { busy: true, chipsWhileBusy: null as boolean | null };
		(globalThis as unknown as { busyPage: typeof state }).busyPage = state;
		const layer = document.querySelector('[data-testid="name-chips"]');
		if (!layer) throw new Error('the page has no name chips layer');
		new MutationObserver((_, observer) => {
			if (layer.querySelectorAll('[data-testid="name-chip"]').length === 0) return;
			state.chipsWhileBusy = state.busy;
			observer.disconnect();
		}).observe(layer, { childList: true, subtree: true });
		const set = (
			globalThis as unknown as { __workbenchStageView: (v: unknown) => number }
		).__workbenchStageView({ zoom: 5, panX: 0, panY: 0 });
		if (set !== 1) throw new Error('the view was not set');
		const until = performance.now() + 2500;
		const channel = new MessageChannel();
		const spin = (): void => {
			const end = performance.now() + 40;
			while (performance.now() < end);
			if (performance.now() < until) channel.port2.postMessage(0);
			else state.busy = false;
		};
		channel.port1.onmessage = spin;
		spin();
	});
	const busyPage = () =>
		page.evaluate(
			() =>
				(globalThis as unknown as { busyPage: { busy: boolean; chipsWhileBusy: boolean | null } })
					.busyPage,
		);
	await expect.poll(async () => (await busyPage()).busy, { timeout: 15_000 }).toBe(false);
	expect((await busyPage()).chipsWhileBusy).toBe(true);
	await expect(chips).toHaveCount(12);
});

test('on a busy page name chips are not chosen in the middle of a gesture that keeps moving the view, but after its last move', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const rows: Row[] = Array.from({ length: 12 }, (_, k) =>
		shape({
			id: `b${k}`,
			shape_type: 'bbox',
			x: 2 + (k % 4) * 30,
			y: 20 + Math.floor(k / 4) * 20,
			width: 20,
			height: 8,
			label: `k${k}`,
		}),
	);
	await openHolding(page, () => rows);
	await fitted(page);
	await stageView(page, { zoom: 0.2, panX: 0, panY: 0 });
	await runIdle(page);
	await expect(page.getByTestId('name-chip')).toHaveCount(0);

	// Back-to-back tasks of 40 ms for 2.5 s, the first 1.2 s of them each moving the view a pixel, as a pan does: the
	// page says whether the chips came while the view was still moving, and whether they came while it was busy.
	await page.mouse.move(0, 0);
	await page.evaluate(() => {
		const state = {
			busy: true,
			moving: true,
			chips: null as null | { moving: boolean; busy: boolean },
		};
		(globalThis as unknown as { busyPage: typeof state }).busyPage = state;
		const layer = document.querySelector('[data-testid="name-chips"]');
		if (!layer) throw new Error('the page has no name chips layer');
		new MutationObserver((_, observer) => {
			if (layer.querySelectorAll('[data-testid="name-chip"]').length === 0) return;
			state.chips = { moving: state.moving, busy: state.busy };
			observer.disconnect();
		}).observe(layer, { childList: true, subtree: true });
		const view = (globalThis as unknown as { __workbenchStageView: (v: unknown) => number })
			.__workbenchStageView;
		const start = performance.now();
		const channel = new MessageChannel();
		let panX = 0;
		const spin = (): void => {
			const now = performance.now();
			if (now - start < 1200) {
				panX -= 1;
				if (view({ zoom: 5, panX, panY: 0 }) !== 1) throw new Error('the view was not set');
			} else state.moving = false;
			const end = performance.now() + 40;
			while (performance.now() < end);
			if (performance.now() - start < 2500) channel.port2.postMessage(0);
			else state.busy = false;
		};
		channel.port1.onmessage = spin;
		spin();
	});
	const busyPage = () =>
		page.evaluate(
			() =>
				(
					globalThis as unknown as {
						busyPage: { busy: boolean; chips: null | { moving: boolean; busy: boolean } };
					}
				).busyPage,
		);
	await expect.poll(async () => (await busyPage()).busy, { timeout: 15_000 }).toBe(false);
	expect((await busyPage()).chips).toEqual({ moving: false, busy: true });
});

/** No two name chips on screen share a pixel, once the chips the view's last change chose are drawn. */
async function expectNoChipOverlaps(page: Page): Promise<void> {
	const overlapping = async () => {
		const boxes = await page
			.getByTestId('name-chip')
			.evaluateAll((all) => all.map((el) => el.getBoundingClientRect().toJSON() as DOMRect));
		const pairs: string[] = [];
		for (let i = 0; i < boxes.length; i += 1)
			for (let j = i + 1; j < boxes.length; j += 1) {
				const a = boxes[i]!;
				const b = boxes[j]!;
				if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)
					pairs.push(`${i} and ${j}`);
			}
		return pairs;
	};
	await expect.poll(overlapping).toEqual([]);
}

test('a selected box’s handle where another shape’s name chip would sit is cleared of that chip at once and takes the drag, and no chip takes the pointer while a press runs, until its release or the window losing focus', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// At 2 CSS pixels a unit, B's chip sits 7 to 25 pixels above B's top left, at A's bottom-right corner.
	const A = { x: 40, y: 40, width: 40, height: 30 };
	await openHolding(page, () => [
		shape({ id: 'a', shape_type: 'bbox', ...A, label: 'figure' }),
		shape({ id: 'b', shape_type: 'bbox', x: 75, y: 78, width: 40, height: 30, label: 'caption' }),
	]);
	await fitted(page);
	const view = { zoom: 2, panX: 0, panY: 0 };
	const at = await stageView(page, view);
	const point = (x: number, y: number) => ({ x: at.x + x * view.zoom, y: at.y + y * view.zoom });
	const chips = page.getByTestId('name-chip');
	await expect(chips.filter({ hasText: 'caption' })).toHaveCount(1);
	// The chips' idle choice held: what the selection takes away goes at once, not when the app is next idle.
	const holdIdle = (hold: boolean) =>
		page.evaluate(
			(on) =>
				(
					globalThis as unknown as { __workbenchHoldFolds: (hold: boolean) => void }
				).__workbenchHoldFolds(on),
			hold,
		);
	await holdIdle(true);
	const middle = point(A.x + A.width / 2, A.y + A.height / 2);
	await page.mouse.click(middle.x, middle.y);
	await expect(page.getByTestId('annotation-detail')).toContainText('figure');
	// Selected, A's handles are clear: B's chip, which would cover the bottom-right one, is left out.
	await expect(chips.filter({ hasText: 'caption' })).toHaveCount(0);
	await expect(chips.filter({ hasText: 'figure' })).toHaveCount(1);
	await holdIdle(false);
	const handle = point(A.x + A.width, A.y + A.height);
	const to = point(A.x + A.width + 10, A.y + A.height + 5);
	await page.mouse.move(handle.x, handle.y);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await expect(chips.first()).toHaveCSS('pointer-events', 'none');
	await page.mouse.up();
	await expect(chips.first()).toHaveCSS('pointer-events', 'auto');
	// A press whose release the window never sees (it lost the focus meanwhile) leaves the chips taking the pointer.
	const empty = point(10, 150);
	await page.mouse.move(empty.x, empty.y);
	await page.mouse.down();
	await expect(chips.first()).toHaveCSS('pointer-events', 'none');
	await page.evaluate(() => window.dispatchEvent(new Event('blur')));
	await expect(chips.first()).toHaveCSS('pointer-events', 'auto');
	await page.mouse.up();
	await expect(page.getByTestId('canvas-save')).toContainText('Unsaved');
	const sent = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const { geometry } = (await sent).postDataJSON() as {
		geometry: { id: string; width: number; height: number }[];
	};
	expect(
		geometry.map(({ id, width, height }) => [id, Math.round(width), Math.round(height)]),
	).toEqual([['a', 50, 35]]);
});

test('a box is resized by its edges whatever outline its row carries', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// The box's corners row by row, as a tool that writes no outline in order gives them: joined up, a figure eight.
	const A = { x: 40, y: 40, width: 40, height: 30, polygon: [40, 40, 80, 40, 40, 70, 80, 70] };
	await openHolding(page, () => [shape({ id: 'a', shape_type: 'bbox', ...A, label: 'figure' })]);
	await fitted(page);
	const view = { zoom: 2, panX: 0, panY: 0 };
	const at = await stageView(page, view);
	const point = (x: number, y: number) => ({ x: at.x + x * view.zoom, y: at.y + y * view.zoom });
	const middle = point(A.x + A.width / 2, A.y + 5);
	await page.mouse.click(middle.x, middle.y);
	await expect(page.getByTestId('annotation-detail')).toContainText('figure');
	const edge = point(A.x + A.width, A.y + A.height / 2);
	await page.mouse.move(edge.x, edge.y);
	await page.mouse.down();
	await page.mouse.move(edge.x + 10 * view.zoom, edge.y, { steps: 4 });
	await page.mouse.up();
	const sent = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const { geometry } = (await sent).postDataJSON() as { geometry: Record<string, unknown>[] };
	expect(geometry).toEqual([
		{ id: 'a', x: 40, y: 40, width: 50, height: 30, polygon: [40, 40, 90, 40, 90, 70, 40, 70] },
	]);
});

test('a box converted to a polygon is one: a turned box’s corners are where it was drawn and move one by one, the picture is filled to them, each step is undone on its own, and it is saved and drawn again as a polygon; where the task’s classes, or the box’s own, take no polygon the button is off and says why', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	// 40 by 20 about (80, 60), turned until its cosine is 0.8 and its sine 0.6: each corner is drawn at a whole place.
	const box = shape({
		id: 'b',
		shape_type: 'bbox',
		x: 60,
		y: 50,
		width: 40,
		height: 20,
		rotation: Math.atan2(3, 4),
		label: 'figure',
	});
	let row = box;
	await openHolding(page, () => [row]);
	// The row reads as the last save of it left it, as the annotator keeps it.
	await page.route(`**/api/annotator/api/annotations/${UNIT}?*`, (route) => {
		if (route.request().method() === 'POST') {
			const body = route.request().postDataJSON() as SaveBody;
			row = { ...row, ...body.edits[0], ...body.geometry[0] };
		}
		return route.fallback();
	});
	const view = { zoom: 2, panX: 0.3, panY: 0.2 };
	let at = { x: 0, y: 0 };
	/** The picture still, at `view`, with nothing of the page drawn over it. */
	const settle = async () => {
		await fitted(page);
		at = await stageView(page, view);
		await stageAlone(page);
		await page.addStyleTag({ content: '[data-testid="canvas-cursor"] { visibility: hidden; }' });
	};
	/** The page point an image point is drawn at. */
	const point = (x: number, y: number) => ({
		x: Math.round(at.x) + Math.floor(view.panX + x * view.zoom),
		y: Math.round(at.y) + Math.floor(view.panY + y * view.zoom),
	});
	/** Whether the shape is filled about its middle, inside the corner that is dragged, and in two places that are in the
	 *  box around the dragged outline and not in the outline. */
	const filled = async () => {
		await page.mouse.move(0, 0);
		return Promise.all(
			[
				[75, 60],
				[96, 64],
				[86, 48],
				[62, 74],
			].map(async ([x, y]) => {
				const p = point(x!, y!);
				return tint(await pixelAt(page, p.x, p.y)) > 4;
			}),
		);
	};
	const AS_DRAWN = [true, true, false, false];
	const CORNER_IN = [true, false, false, false];
	const HOVER: Rgb = [0x25, 0x63, 0xeb];
	const select = async () => {
		const middle = point(80, 60);
		await page.mouse.click(middle.x, middle.y);
		await expect(page.getByTestId('annotation-detail')).toContainText('figure');
	};
	const convert = page.getByRole('button', { name: 'Convert to polygon' });
	const unsaved = page.getByTestId('canvas-save').filter({ hasText: 'Unsaved' });
	await settle();
	await expect.poll(filled).toEqual(AS_DRAWN);

	// By its key: the selection is a polygon at once, which nothing converts; one undo and it is the box the item holds.
	await select();
	await expect(convert).toBeEnabled();
	await page.keyboard.press('p');
	await expect(convert).toBeDisabled();
	await expect(unsaved).toHaveCount(1);
	await page.keyboard.press('Control+z');
	await expect(convert).toBeEnabled();
	await expect(unsaved).toHaveCount(0);

	// By its button, then its right corner dragged inwards, from where the turned box has it.
	await convert.click();
	const corner = point(102, 64);
	const inwards = point(84, 62);
	await page.mouse.move(corner.x, corner.y);
	await expect
		.poll(async () => near(await pixelAt(page, corner.x, corner.y), HOVER, 12))
		.toBe(true);
	await page.mouse.down();
	await page.mouse.move(inwards.x, inwards.y, { steps: 4 });
	await page.mouse.up();
	await expect.poll(filled).toEqual(CORNER_IN);
	await page.keyboard.press('Control+z');
	await expect.poll(filled).toEqual(AS_DRAWN);
	await page.keyboard.press('Control+Shift+z');
	await expect.poll(filled).toEqual(CORNER_IN);

	const sent = saved(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	const body = (await sent).postDataJSON() as {
		edits: SaveBody['edits'];
		geometry: {
			id: string;
			x: number;
			y: number;
			width: number;
			height: number;
			polygon: number[];
		}[];
	};
	expect(body.edits).toEqual([{ id: 'b', shape_type: 'polygon' }]);
	expect(
		body.geometry.map((g) => ({
			id: g.id,
			box: [g.x, g.y, g.width, g.height].map((v) => Number(v.toFixed(3))),
			corners: g.polygon.map((v) => Number(v.toFixed(3))),
		})),
	).toEqual([{ id: 'b', box: [58, 40, 32, 40], corners: [70, 40, 84, 62, 90, 80, 58, 56] }]);
	await expect(page.getByTestId('canvas-save')).toContainText('Saved');

	// Read again, the row still carries the box's turn, and the polygon is drawn where its corners are.
	await page.reload();
	await settle();
	await expect.poll(filled).toEqual(CORNER_IN);

	// The same box where every class of the task is drawn as a box, then where its own is: the button is off, its tooltip
	// says why, and the key leaves the box a box.
	let caption = ['bbox'];
	await page.route(/\/api\/annotator\/tasks\/pages-t1$/, async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		const json = (await (await route.fetch()).json()) as { ontology: { classes: unknown[] } };
		const classes = [
			{ name: 'figure', tools: ['bbox'], required: false, transcribe: false, attributes: [] },
			{ name: 'caption', tools: caption, required: false, transcribe: false, attributes: [] },
		];
		await route.fulfill({ json: { ...json, ontology: { ...json.ontology, classes } } });
	});
	row = box;
	for (const [tools, why] of [
		[['bbox'], 'no class of this task takes a polygon'],
		[['polygon'], 'the class figure takes no polygon'],
	] as const) {
		caption = [...tools];
		await page.reload();
		await page
			.getByTestId('annotation-list')
			.getByRole('button', { name: /^figure/ })
			.click();
		await expect(convert).toBeDisabled();
		await page.keyboard.press('p');
		await expect(unsaved).toHaveCount(0);
		// The pointer goes there whether or not the button takes it: one that takes none opens no tooltip.
		await convert.hover({ force: true });
		await expect(
			page
				.locator('[data-slot="tooltip-content"]')
				.filter({ hasText: `Convert to polygon · ${why}` }),
		).toBeVisible();
	}
});

test('a relabelled shape’s name chip says its new class whatever the layers are grouped by', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await openHolding(page, () => [
		shape({ id: 'c', shape_type: 'bbox', x: 40, y: 40, width: 60, height: 40, label: 'caption' }),
	]);
	await fitted(page);
	await page.getByLabel('Group annotations by column').click();
	await page.getByRole('option', { name: 'Status', exact: true }).click();
	const chips = page.getByTestId('name-chip');
	await expect(chips).toHaveText(['caption']);
	await clickImage(page, { x: 70, y: 60 });
	await expect(page.getByTestId('annotation-detail')).toContainText('caption');
	await page.keyboard.press('1');
	await expect(chips).toHaveText(['figure']);
});

test('compare draws the other version’s shapes under the item’s own, each coloured from the style table by how it pairs: one only it has, one that differs, one alike', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await servePicture(
		page,
		png(SIZE, SIZE, () => [255, 255, 255]),
	);
	await page.goto('/projects/pages/tasks/pagesg-r1');
	await ready(page);
	await fitted(page);
	await compareWith(page, /^r2 · /);
	await expect(page.getByTestId('compare-summary')).toHaveText('6 differences · 2 alike');
	await stageAlone(page);
	const view = { zoom: 4, panX: 4, panY: 4 };
	const at = await stageView(page, view);
	const pixel = (x: number, y: number) =>
		pixelAt(page, at.x + view.panX + x * view.zoom, at.y + view.panY + y * view.zoom);
	/** A compared stroke at 0.95 over white, its colour `rgb`, within a few steps. */
	const stroke = (rgb: Rgb): Rgb => rgb.map((c) => Math.round(255 * 0.05 + c * 0.95)) as Rgb;
	const near = (a: Rgb, b: Rgb) => Math.max(...a.map((c, i) => Math.abs(c - b[i]!))) <= 24;
	// Theirs alone: the box at 100, 10 the item has not, amber, on its top edge.
	await expect.poll(async () => near(await pixel(120, 10), stroke([0xf5, 0x9e, 0x0b]))).toBe(true);
	// Alike: their figure a unit right of the item's, grey, on its left edge; the item's own left edge is not grey.
	expect(near(await pixel(11, 30), stroke([0x94, 0xa3, 0xb8]))).toBe(true);
	expect(near(await pixel(10, 30), stroke([0x94, 0xa3, 0xb8]))).toBe(false);
	expect(near(await pixel(10, 30), [255, 255, 255])).toBe(false);
	// Differs: their mark a unit right of the item's, pink, on the right of its ring.
	const ring = 4 / view.zoom;
	expect(near(await pixel(31 + ring, 130), stroke([0xdb, 0x27, 0x77]))).toBe(true);
});

test("a canvas opened from a dataset's page reads the dataset at its latest, never at the versions the page pinned", async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await page.goto('/datasets/lake~acme%24letters');
	// The page signs the first letter's picture at the versions it opened at.
	const pinned = page.waitForRequest(
		(req) => req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/api/signed-media'),
	);
	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A letter from the harbour/ })
		.click();
	expect(new URL((await pinned).url()).searchParams.getAll('at')).toEqual(
		expect.arrayContaining([`chunks@${versionAt(3)}`, `documents@${versionAt(3)}`]),
	);
	// The letters' documents written again since the page opened.
	const query = new URLSearchParams({
		sub: who.sub,
		dataset: 'lake~acme$letters',
		table: 'documents',
		version: '4',
	});
	expect((await page.request.post(`${EDGE}/api/viewer/__write?${query}`)).ok()).toBe(true);

	const asked: URL[] = [];
	page.on('request', (req) => {
		const url = new URL(req.url());
		if (url.pathname.endsWith('/descriptor') || url.pathname.endsWith('/api/signed-media'))
			asked.push(url);
	});
	// Followed in the app as any link to the canvas is, so what the page held is still in memory.
	await page.evaluate(() => {
		const link = document.createElement('a');
		link.href = '/projects/pages/tasks/pages-t1';
		document.body.append(link);
		link.click();
	});
	await ready(page);

	expect(asked.map((url) => url.pathname.split('/').at(-1))).toEqual(
		expect.arrayContaining(['descriptor', 'signed-media']),
	);
	expect(asked.filter((url) => url.searchParams.has('at')).map(String)).toEqual([]);
});
