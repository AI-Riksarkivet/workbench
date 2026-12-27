import type { Page } from '@playwright/test';
import { EDGE } from './ports';
import { expect, person, signIn, test, type ConsoleGuard } from './session';

// The app's own files that do not come: a short break heals by itself, a longer one is said on a page with a way to try
// again, and nothing is ever a blank page. Each wait is the app's own (0.5, 1.5 and 3.5 s, `#lib/again.ts`).

/** The waits spent, and a loaded host's drawing after them. */
const PAST_THE_WAITS = { timeout: 20_000 };

/** Fail every file of the app whose address matches `files`, as a dropped connection does, until told to stop. */
async function failing(
	page: Page,
	consoleGuard: ConsoleGuard,
	files: RegExp,
): Promise<{ stop: () => void }> {
	const why = 'the app’s files, failed by this test';
	consoleGuard.allowRefusal('ERR_FAILED', files, why);
	consoleGuard.allowUncaught(/dynamically imported module|a file of the app did not come/, why);
	let on = true;
	await page.route(files, (route) => (on ? route.abort() : route.continue()));
	return { stop: () => (on = false) };
}

const unloaded = (page: Page) =>
	page.getByRole('heading', { name: 'The workbench could not be loaded' });
const datasets = (page: Page) => page.getByRole('heading', { level: 1, name: 'Datasets' });

const documents = (page: Page): string[] => {
	const asked: string[] = [];
	page.on('request', (request) => {
		if (request.isNavigationRequest() && request.url().startsWith(`${EDGE}/datasets`))
			asked.push(request.url());
	});
	return asked;
};

test('the script that starts the app and its stylesheet, lost for a moment, are asked for again and the app opens', async ({
	page,
	context,
	consoleGuard,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets');
	await expect(datasets(page)).toBeVisible();
	const lost = await failing(page, consoleGuard, /\/entry\/start\.|\/assets\/0\.[^/]*\.css/);
	const asked = documents(page);
	// The start script has failed for good: nothing of SvelteKit's asks for it again.
	const failed = page.waitForEvent('pageerror');
	await page.reload();
	await failed;
	lost.stop();

	await expect(datasets(page)).toBeVisible();
	await expect(page.locator('body')).toHaveCSS('margin', '0px');
	await expect(unloaded(page)).toBeHidden();
	// Asked for in place: the document was loaded once by the reload, and once more only by the silent sign-in's return.
	expect(asked.length).toBeLessThanOrEqual(2);
});

for (const [what, files] of [
	['the script that starts the app', /\/entry\/start\./],
	['the root page’s code', /\/nodes\/0\./],
	['a stylesheet', /\/assets\/0\.[^/]*\.css/],
	['every file, the one that watches for them too', /\/_app\/|\/browser-check\.js/],
] as const)
	test(`a first load that cannot have ${what} says so, and Try again opens the app`, async ({
		page,
		context,
		consoleGuard,
	}) => {
		await signIn(context, person('Ada'));
		const lost = await failing(page, consoleGuard, files);
		await page.goto('/datasets#kept');
		// With no script at all the page shows by the clock of its own style, which is wound on here.
		if (files.source.includes('browser-check'))
			await page.evaluate(() => {
				for (const clock of document.getAnimations()) clock.finish();
			});
		await expect(unloaded(page)).toBeVisible(PAST_THE_WAITS);
		await expect(datasets(page)).toBeHidden();

		lost.stop();
		await page.getByRole('link', { name: 'Try again' }).click();
		await expect(datasets(page)).toBeVisible();
		await expect(unloaded(page)).toBeHidden();
		// The whole address, but where no script was there to load it again as it stood.
		if (!files.source.includes('browser-check')) await expect(page).toHaveURL(/\/datasets#kept$/);
	});

test('a page whose code does not come is opened when it comes in time, else says so and Try again opens it, the app never loaded again', async ({
	page,
	context,
	consoleGuard,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets');
	await expect(datasets(page)).toBeVisible();
	await page.evaluate(() => Object.assign(window, { sameDocument: true }));
	const same = () => page.evaluate(() => 'sameDocument' in window);
	const projects = page.getByRole('heading', { level: 1, name: 'Projects' });
	const refused = page.getByRole('heading', { name: 'This page could not be loaded' });

	const lost = await failing(page, consoleGuard, /\/nodes\//);
	await page.getByRole('link', { name: 'Annotate' }).click();
	await expect(refused).toBeVisible(PAST_THE_WAITS);
	const failed = page.waitForEvent('requestfailed');
	await page.getByRole('button', { name: 'Try again' }).click();
	await failed;
	// Lost for a moment only: the press that is waiting finds it.
	lost.stop();
	await expect(projects).toBeVisible();
	await expect(refused).toBeHidden();
	expect(await same()).toBe(true);
});

test('a tab left open over a new release opens the page asked for in that release', async ({
	page,
	context,
	consoleGuard,
	request,
}) => {
	// A file no release here has: refused as one, never answered with the app's page nor kept.
	const gone = await request.get('/_app/immutable/nodes/13.gone.js');
	expect(gone.status()).toBe(404);
	expect(gone.headers()['cache-control']).toBe('no-store');

	await signIn(context, person('Ada'));
	await page.goto('/datasets');
	await expect(datasets(page)).toBeVisible();
	consoleGuard.allowRefusal(404, /\/_app\/immutable\//, 'a file gone with its release');
	const old = await page.evaluate(() => performance.timeOrigin);
	const inOld = async () => (await page.evaluate(() => performance.timeOrigin)) === old;
	await page.route('**/_app/version.json', (route) => route.fulfill({ json: { version: 'next' } }));
	let released = false;
	await page.route('**/_app/immutable/nodes/**', (route) =>
		released ? route.continue() : route.fulfill({ status: 404, body: '' }),
	);
	page.on('request', (asked) => {
		if (asked.isNavigationRequest()) released = true;
	});

	await page.getByRole('link', { name: 'Annotate' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible();
	expect(await inOld()).toBe(false);
});
