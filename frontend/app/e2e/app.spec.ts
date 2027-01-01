import type { Page } from '@playwright/test';
import {
	AFTER_THE_WAIT_MS,
	adapterAnswersLate,
	sawUnsupported,
	watchUnsupported,
	WITHIN_THE_WAIT_MS,
} from './adapter';
import { ACCENT_SURFACES, ACCENT_TINTS, THEME_IDS } from './appearance-lists';
import { accentOnSurfaces, textContrast } from './contrast';
import { expect, test, callsOf, person, signIn, watchCsp } from './session';
import { EDGE } from './ports';

// The app's seams on the built app: sign-in with PKCE and DPoP, a valid proof on every call, the CSP
// header, the dataset list, and one dataset page with search, signed media and the atlas.

/** Open the account menu and read who the navbar says is signed in. */
async function accountMenu(page: Page): Promise<string> {
	await page.getByRole('button', { name: 'Account' }).click();
	const text = await page.getByRole('menu').innerText();
	await page.keyboard.press('Escape');
	return text;
}

// Ada holds no project role and explores; Labeler annotates one project and nothing else (`e2e/mock-projects.ts`).
for (const name of ['Ada', 'Labeler'])
	test(`a signed-out visit signs in through the issuer and lands where it asked, named by GET /me: ${name} @journey-sign-in`, async ({
		page,
		context,
	}) => {
		const who = person(name);
		await signIn(context, who);

		await page.goto('/datasets?project=acme');

		await expect(page).toHaveURL(`${EDGE}/datasets?project=acme`);
		await expect(page.getByRole('heading', { level: 1, name: 'Datasets' })).toBeVisible();
		expect(await accountMenu(page)).toMatch(
			new RegExp(`${name}\\s+${name.toLowerCase()}@example\\.com`),
		);
		const calls = await callsOf(page, who);
		expect(calls).toContainEqual({ service: 'annotator', method: 'GET', path: '/me', status: 200 });
	});

// Where a sign-in at the root lands is read from the person's project roles in `GET /me` (`e2e/mock-projects.ts`), one
// case per way out of `#lib/landing.ts`: Ada holds no working role, Steward administers an organisation (with no
// projects) and labels elsewhere, and Reviewer reviews, so each opens on the datasets; Labeler labels in one project and
// opens on its queue, and Outsider, in no organisation, labels in two of different organisations and opens on the
// projects, which lists both. Labeler signs in at a path naming no page, which the sign-in sends to the root.
for (const [name, start, landing, heading, listed] of [
	['Ada', '/', '/datasets', 'Datasets', []],
	['Steward', '/', '/datasets', 'Datasets', []],
	['Reviewer', '/', '/datasets', 'Datasets', []],
	['Labeler', '/no-such-page', '/projects/letters', 'Letters', []],
	['Outsider', '/', '/projects', 'Projects', ['Letters', 'Charters']],
] as const)
	test(`a sign-in lands where the person's roles say: ${name} on ${landing}`, async ({
		page,
		context,
	}) => {
		await signIn(context, person(name));

		await page.goto(start);

		await expect(page).toHaveURL(`${EDGE}${landing}`);
		await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
		const elsewhere = page.getByRole('list', { name: 'Projects you label in elsewhere' });
		for (const title of listed)
			await expect(elsewhere.getByRole('link', { name: new RegExp(title) })).toBeVisible();
	});

test('every call carries a DPoP proof for exactly that request, and a proof is good once', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	const sent = page.waitForRequest((req) => req.url().endsWith('/api/viewer/api/datasets'));

	await page.goto('/datasets');
	await expect(page.getByRole('link', { name: /^Letters\b/ })).toBeVisible();

	const calls = await callsOf(page, who);
	expect(calls.length).toBeGreaterThanOrEqual(2);
	expect(calls.filter((call) => call.refused !== undefined)).toEqual([]);
	// The proof the app sent, replayed: refused, because its jti was spent; and the same token with that
	// proof to another URL is refused for its htu.
	const headers = await (await sent).allHeaders();
	expect(headers.authorization).toMatch(/^DPoP /);
	const replay = await page.request.get(`${EDGE}/api/viewer/api/datasets`, {
		headers: { authorization: headers.authorization ?? '', dpop: headers.dpop ?? '' },
	});
	expect(replay.status()).toBe(401);
	expect((await replay.json()).detail).toContain('jti was already used');
	const bearer = await page.request.get(`${EDGE}/api/viewer/api/datasets`, {
		headers: { authorization: (headers.authorization ?? '').replace(/^DPoP/, 'Bearer') },
	});
	expect(bearer.status()).toBe(401);
});

test('the CSP is a header, strict, and the pages report no violation', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	const violations = await watchCsp(page);
	// The atlas's own refusal is the page drawn here; `webgpu.spec.ts` draws it under the CSP.
	test.slow();
	await adapterAnswersLate(page, AFTER_THE_WAIT_MS, true);

	const response = await page.goto('/datasets');
	await page.waitForURL(/\/datasets$/);
	const document = await page.request.get(`${EDGE}/datasets`);
	const policy = document.headers()['content-security-policy'] ?? '';
	expect(policy).toContain("default-src 'self'");
	expect(policy).toMatch(/script-src 'self' 'sha256-[^']+'/);
	expect(policy).not.toContain('unsafe-eval');
	expect(policy).toContain("frame-ancestors 'none'");
	expect(document.headers()['x-content-type-options']).toBe('nosniff');
	expect(document.headers()['referrer-policy']).toBe('no-referrer');
	expect(await document.text()).not.toContain('http-equiv="content-security-policy"');
	expect(response).not.toBeNull();

	await page.getByRole('link', { name: /^Letters\b/ }).click();
	// The datasets page has a search field of its own.
	await expect(page.getByRole('region', { name: 'Results' })).toBeVisible();
	await page.getByRole('searchbox').fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	await expect(
		page.getByRole('list', { name: 'Search results' }).getByRole('listitem'),
	).toHaveCount(3);
	await expect(page.getByText('WebGPU is required (no GPU adapter available)')).toBeVisible();
	expect(await violations()).toEqual([]);
});

test('a supported browser whose GPU adapter answers slowly starts the app, and is never shown the unsupported page', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await watchUnsupported(page);
	await adapterAnswersLate(page, WITHIN_THE_WAIT_MS);

	await page.goto('/datasets');

	await expect(page.getByRole('heading', { level: 1, name: 'Datasets' })).toBeVisible();
	expect(await sawUnsupported(page)).toBe(false);
});

test('the datasets are a gallery: each named, counted and linked, a picture dataset under its documents’ thumbnails, at a bounded cost @journey-open', async ({
	page,
	context,
}) => {
	const who = person('Edsger');
	await signIn(context, who);
	// A window that ends above the maps' card, by less than a card is read ahead, and further above the reels'.
	await page.setViewportSize({ width: 1280, height: 360 });
	await page.goto('/datasets?project=acme');

	const list = page.getByRole('list', { name: 'Datasets in The lakehouse' });
	await expect(list.getByRole('link')).toHaveCount(9);
	const letters = list.getByRole('link', { name: /^Letters\b/ });
	await expect(letters).toHaveAccessibleName(/^Letters Pictures · 6 tables · 32 rows/);
	// Its id is not read out: it is there for who points at the name.
	await expect(letters.getByTitle('lake~acme$letters', { exact: true })).toHaveText('Letters');
	await expect(letters.getByRole('img', { name: 'Map' })).toBeVisible();
	await expect(letters).toHaveAttribute('href', '/datasets/lake~acme%24letters?project=acme');
	await expect(page).toHaveTitle('Datasets · workbench');
	// Three of its documents, drawn.
	const pictures = letters.getByTestId('cover').locator('img');
	await expect(pictures).toHaveCount(3);
	await expect
		.poll(() => pictures.last().evaluate((img: HTMLImageElement) => img.naturalWidth))
		.toBeGreaterThan(0);

	// What the covers asked: one short page of documents and one signing for a dataset that declares thumbnails, a little
	// before its card is scrolled into sight, and nothing of one that declares none.
	const maps = list.getByRole('link', { name: /^Maps\b/ });
	await expect(maps).not.toBeInViewport();
	const asked = async (path: string) =>
		(await callsOf(page, who)).filter((c) => c.path === path).map((c) => c.query ?? '');
	const covered = async () =>
		(await asked('/api/documents')).map((q) => new URLSearchParams(q).get('dataset')).sort();
	await expect.poll(covered).toEqual(['lake~acme$letters', 'lake~acme$maps']);
	await list.getByRole('link', { name: /^Reels\b/ }).scrollIntoViewIfNeeded();
	await expect.poll(covered).toEqual(['lake~acme$letters', 'lake~acme$maps', 'lake~acme$reels']);
	for (const query of await asked('/api/documents'))
		expect(new URLSearchParams(query).get('per_page')).toBe('3');
	expect(await asked('/api/signed-media')).toHaveLength(1);

	await letters.click();
	await expect(page.getByRole('list', { name: 'Documents' }).getByRole('listitem')).toHaveCount(3);
});

test('the tables that publishes wrote stand on a shelf of their own, after the datasets', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.route(/\/api\/viewer\/api\/datasets\/lake~acme%24films\/summary$/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { facts: { published_labels: boolean } };
		body.facts.published_labels = true;
		await route.fulfill({ response: answer, json: body });
	});
	await page.goto('/datasets');

	const published = page.getByRole('list', { name: 'Published labels' });
	await expect(published.getByRole('link')).toHaveText([/Films/]);
	const lake = page.getByRole('list', { name: 'Datasets in The lakehouse' });
	await expect(lake.getByRole('link', { name: /^Letters\b/ })).toBeVisible();
	await expect(lake.getByRole('link', { name: /^Films\b/ })).toHaveCount(0);

	// They are a kind like any other, found by it alone.
	await page.getByRole('radio', { name: /^Published labels/ }).click();
	await expect(published.getByRole('link')).toHaveCount(1);
	await expect(lake).toHaveCount(0);
});

test('a dataset is found by a search, a kind or a source, which the address holds, and the list may be lines, kept in the browser', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets?project=acme');
	const datasets = page.getByRole('main').getByRole('list', { name: /^Datasets in / });
	await expect(datasets.getByRole('link')).toHaveCount(10);
	const kind = page.getByRole('radiogroup', { name: 'Kind' });

	await kind.getByRole('radio', { name: /^Text/ }).click();
	await expect(datasets.getByRole('link')).toHaveCount(1);
	await expect(datasets.getByRole('link', { name: /^Memos\b/ })).toBeVisible();
	await kind.getByRole('radio', { name: 'All' }).click();
	await page.getByRole('searchbox', { name: 'Search the datasets' }).fill('field survey');
	await expect(datasets.getByRole('link')).toHaveCount(1);
	await expect(page.getByTestId('datasets-count')).toHaveText('1 of 10 datasets');
	await expect(page).toHaveURL(/\/datasets\?project=acme&q=field\+survey$/);
	await page.getByRole('radio', { name: 'List' }).click();

	await page.reload();
	await expect(page.getByRole('searchbox', { name: 'Search the datasets' })).toHaveValue(
		'field survey',
	);
	await expect(page.getByRole('radio', { name: 'List' })).toBeChecked();
	await expect(datasets.getByRole('link', { name: /^Survey\b/ })).toBeVisible();
	await expect(page.getByTestId('cover')).toHaveCount(0);

	await page.getByRole('searchbox', { name: 'Search the datasets' }).fill('nothing of the kind');
	await page.getByRole('button', { name: 'Show every dataset' }).click();
	await expect(datasets.getByRole('link')).toHaveCount(10);
});

test('a description that no longer applies is one mark on the card, whose words say why and offer who may describe the dataset to do it again', async ({
	page,
	context,
}) => {
	const who = person('Edsger');
	await signIn(context, who);
	const problem =
		"the descriptor a person set names 'shots', which was made again since it was set, so it no longer applies";
	await page.route(/\/api\/viewer\/api\/datasets\/lake~acme%24films\/summary$/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { facts: { problem: string | null } };
		body.facts.problem = problem;
		await route.fulfill({ response: answer, json: body });
	});
	await page.goto('/datasets');

	const films = page.getByRole('link', { name: /^Films\b/ });
	await expect(films).toHaveAccessibleName(new RegExp(`shown as a table: ${problem}`));
	// Whether they may describe it is asked only once the words are open.
	const standings = async () =>
		(await callsOf(page, who)).filter((c) => c.path.startsWith('/descriptors/')).length;
	expect(await standings()).toBe(0);
	await page.getByRole('button', { name: 'What is wrong with Films' }).click();
	await expect(page.getByRole('dialog')).toContainText(`Shown as a table: ${problem}.`);

	await page.getByRole('button', { name: 'Describe it again' }).click();

	await expect(page).toHaveURL(/\/datasets\/lake~acme%24films/);
	// The Schema panel's editor, over the whole dock.
	const schema = page.getByRole('region', { name: 'Schema', exact: true });
	await expect(schema.getByRole('button', { name: 'Save description' })).toBeVisible();
	await expect(page.getByRole('region', { name: 'Rows', exact: true })).toHaveCount(0);
});

test('a dataset whose read was not answered is said to be not read yet, never that it cannot be opened, and is read again on the reader’s word', async ({
	consoleGuard,
	page,
	context,
}) => {
	const summary = /\/api\/viewer\/api\/datasets\/lake~acme%24films\/summary$/;
	consoleGuard.allowRefusal('ERR_FAILED', summary, 'the test drops every read of one summary');
	await signIn(context, person('Edsger'));
	await page.route(summary, (route) => route.abort());
	await page.goto('/datasets');

	const films = page.getByRole('link', { name: /^Films\b/ });
	// Said once the read has been asked four times, over some 5 s (`#lib/api/client.ts`).
	await expect(films).toHaveAccessibleName(/not read yet/, { timeout: 15_000 });
	await expect(films).not.toHaveAccessibleName(/could not be opened/);
	// The kinds known stand, and say how many they leave out.
	const find = page.getByRole('search', { name: 'Find a dataset' });
	await expect(find.getByRole('radio', { name: /^Pictures/ })).toBeVisible();
	await expect(find.getByRole('button', { name: '1 not read yet' })).toBeVisible();

	await page.unroute(summary);
	await page.getByRole('button', { name: 'Try again: Films' }).click();

	await expect(films).toHaveAccessibleName(/rows/);
	await expect(films).toBeFocused();
	await expect(find.getByRole('button', { name: /not read yet/ })).toHaveCount(0);
	await expect(page).toHaveURL(/\/datasets$/);
});

test('a dataset’s read that failed in the viewer is asked again by its card, and shown', async ({
	consoleGuard,
	page,
	context,
}) => {
	const summary = /\/api\/viewer\/api\/datasets\/lake~acme%24films\/summary$/;
	consoleGuard.allowRefusal(500, summary, 'the test fails the first read of one summary');
	await signIn(context, person('Edsger'));
	await page.route(
		summary,
		(route) => route.fulfill({ status: 500, json: { detail: 'Internal Server Error' } }),
		{ times: 1 },
	);
	await page.goto('/datasets');

	const films = page.getByRole('link', { name: /^Films\b/ });
	await expect(films).toHaveAccessibleName(/not read yet\s*: Internal Server Error/);
	await expect(films).toHaveAccessibleName(/rows/);
});

test('a cover’s picture whose bytes were dropped is loaded again', async ({
	consoleGuard,
	page,
	context,
}) => {
	const bytes = /\/api\/viewer\/api\/signed-media\/[^/]+$/;
	consoleGuard.allowRefusal('ERR_FAILED', bytes, 'the test drops the first load of each picture');
	await signIn(context, person('Edsger'));
	const dropped = new Set<string>();
	await page.route(bytes, (route) => {
		const url = route.request().url();
		if (dropped.has(url)) return route.continue();
		dropped.add(url);
		return route.abort();
	});
	await page.goto('/datasets');

	const cover = page.getByRole('link', { name: /^Letters\b/ }).getByTestId('cover');
	await expect.poll(() => dropped.size).toBeGreaterThan(0);
	await expect(cover.locator('img').first()).toHaveJSProperty('complete', true);
	await expect
		.poll(() =>
			cover
				.locator('img')
				.first()
				.evaluate((img: HTMLImageElement) => img.naturalWidth),
		)
		.toBeGreaterThan(0);
});

test('a source that did not answer in time says why on its own shelf, the others are listed, and the list is read again @journey-open', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/viewer\/api\/datasets$/,
		'the test answers one read again of the list with a 503',
	);
	await signIn(context, person('Edsger'));
	// The viewer's answer when the lakehouse held its listings past the list's deadline, the archive answered
	// only part of its walk by then, and a third source's root could not be listed at all: what answered, and
	// each of the three with why.
	const late = 'it did not answer within 5 s';
	const failed = 'it could not be read right now';
	await page.route('**/api/viewer/api/datasets', async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as {
			sources: ({ name: string; datasets: unknown[]; unanswered: string | null } & Record<
				string,
				unknown
			>)[];
		};
		for (const source of body.sources) {
			if (source.name === 'lake') Object.assign(source, { datasets: [], unanswered: late });
			if (source.name === 'archive') source.unanswered = late;
		}
		const scans = { name: 'scans', kind: 'tables', title: 'Scans', truncated: false };
		body.sources.push({
			...scans,
			datasets: [],
			unlisted: [{ id: 'scans~', reason: failed }],
			unanswered: null,
		});
		await route.fulfill({ response: answer, json: body });
	});
	await page.goto('/datasets');

	await expect(page.getByRole('button', { name: '3 sources not shown in full' })).toBeVisible();
	const lake = page.getByRole('region', { name: 'The lakehouse' });
	await expect(lake.getByRole('status')).toContainText(`Not shown: ${late}`);
	await expect(lake.getByRole('list', { name: 'Datasets in The lakehouse' })).toHaveCount(0);
	const archive = page.getByRole('region', { name: 'Field archive' });
	await expect(archive.getByRole('status').first()).toContainText(
		`Shown only as far as it answered: ${late}`,
	);
	await expect(archive.getByRole('link')).toHaveCount(1);
	// The root's own reason is said once, under its heading, not again as a namespace not listed.
	const scans = page.getByRole('region', { name: 'Scans' });
	await expect(scans.getByRole('status')).toContainText(`Not shown: ${failed}`);
	await expect(scans.getByRole('list', { name: 'Not listed' })).toHaveCount(0);

	// The read again is held until the test lets it go, then answered 503: a second press meanwhile sends
	// nothing, and the failure is said while the list it had stays.
	const asked: string[] = [];
	page.on('request', (req) => {
		if (req.url().endsWith('/api/viewer/api/datasets')) asked.push(req.url());
	});
	let letGo = (): void => {};
	const held = new Promise<void>((resolve) => {
		letGo = resolve;
	});
	await page.unroute('**/api/viewer/api/datasets');
	await page.route('**/api/viewer/api/datasets', async (route) => {
		await held;
		await route.fulfill({ status: 503, json: { detail: 'the viewer is busy' } });
	});
	const again = lake.getByRole('button', { name: 'Try again' });
	await again.focus();
	await page.keyboard.press('Enter');
	await expect(lake.getByRole('status')).toContainText('Reading the list again…');
	await expect(again).toHaveAttribute('aria-disabled', 'true');
	await page.keyboard.press('Enter');
	await expect.poll(() => asked.length).toBe(1);
	letGo();
	await expect(page.getByRole('alert')).toContainText('The list could not be read again just now');
	await expect(archive.getByRole('link')).toHaveCount(1);

	await page.unroute('**/api/viewer/api/datasets');
	await page.keyboard.press('Enter');
	await expect(
		page.getByRole('list', { name: 'Datasets in The lakehouse' }).getByRole('link'),
	).toHaveCount(9);
	await expect(page.getByTestId('source-cut')).toHaveCount(0);
	await expect(page.getByRole('heading', { level: 1, name: 'Datasets' })).toBeFocused();
	expect(asked).toHaveLength(2);
});

test('a dataset page searches through Arrow and shows signed media @journey-search', async ({
	page,
	context,
}) => {
	const who = person('Margaret');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters');
	await expect(page).toHaveTitle('Letters · Datasets · workbench');

	await page.getByRole('searchbox').fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	const results = page.getByRole('list', { name: 'Search results' });
	await expect(results.getByRole('listitem')).toHaveCount(3);
	// Each card's thumbnail and its chunk's frame, signed in one batch and loaded same-origin.
	const thumbnail = results.getByRole('listitem').first().locator('img').first();
	await expect
		.poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.naturalWidth))
		.toBeGreaterThan(0);

	await results.getByRole('button', { name: /The ships came into the harbour/ }).click();
	// The player names the document and the page it opened; the page's picture is the WebGPU project's to draw
	// (`player.spec.ts`).
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('heading', { name: 'A letter from the harbour' })).toBeVisible();
	await expect(player.getByTestId('viewer-position')).toHaveText('Page 1 of 2');

	const calls = await callsOf(page, who);
	expect(calls.filter((call) => call.refused !== undefined)).toEqual([]);
	for (const path of [
		'/api/search',
		'/api/signed-media',
		'/api/documents',
		'/api/datasets/lake~acme%24letters/descriptor',
	]) {
		expect(calls.some((call) => call.path === path && call.status === 200)).toBe(true);
	}
	// The thumbnails, frames and media of one search went as ONE batch, not one request per image.
	const batches = calls.filter((call) => call.path === '/api/signed-media');
	expect(batches.length).toBeLessThanOrEqual(3);
});

test('a search answering several rows of one document lists each row', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');

	await page.getByRole('searchbox').fill('repeated');
	await page.getByRole('button', { name: 'Search', exact: true }).click();

	await expect(
		page.getByRole('list', { name: 'Search results' }).getByRole('listitem'),
	).toHaveCount(3);
});

for (const { viewer, door } of [
	{ viewer: 'cannot be reached', door: /\/api\/viewer\/api\/datasets\/[^/]+\/descriptor(\?|$)/ },
	{
		viewer: 'does not say what the dataset is',
		door: /\/api\/viewer\/api\/datasets\/[^/?]+(\?|$)/,
	},
])
	test(`a viewer that ${viewer} is told apart from a dataset that does not exist, and is tried again`, async ({
		consoleGuard,
		page,
		context,
	}) => {
		consoleGuard.allowRefusal(502, door, 'the test routes this door to a 502, as the edge does');
		await signIn(context, person('Barbara'));
		// The edge's answer for a service it cannot reach.
		await page.route(door, (route) =>
			route.fulfill({
				status: 502,
				contentType: 'text/plain',
				body: 'Bad Gateway: the viewer service could not be reached',
			}),
		);
		await page.goto('/datasets/lake~acme%24letters');
		// Asked four times over some 5 s before it is said (`#lib/api/client.ts`).
		await expect(page.getByRole('alert')).toHaveText('This dataset cannot be shown right now.', {
			timeout: 15_000,
		});
		await expect(page.getByText('that you can see')).toHaveCount(0);

		await page.unroute(door);
		// While the viewer keeps it waiting, Try again says it tries, and more presses ask nothing more.
		const { promise: held, resolve: answer } = Promise.withResolvers<void>();
		let asked = 0;
		await page.route(door, async (route) => {
			asked += 1;
			await held;
			await route.fallback();
		});
		const again = page.getByRole('button', { name: 'Try again' });
		await again.click();
		await expect(again).toHaveAttribute('aria-busy', 'true');
		await expect.poll(() => asked).toBe(1);
		await again.click({ force: true });
		await again.press('Enter');
		expect(asked).toBe(1);
		answer();
		await expect(page.getByRole('region', { name: 'Results' })).toBeVisible();
	});

test('the datasets are shown while the annotator has not said who the reader is, and the account is named once it has', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	const { promise: held, resolve: answer } = Promise.withResolvers<void>();
	await page.route('**/api/annotator/me', async (route) => {
		await held;
		await route.fallback();
	});
	await page.goto('/datasets');
	await expect(page.getByRole('main').getByRole('link', { name: 'Letters' }).first()).toBeVisible();
	expect(await accountMenu(page)).toContain('Not known yet');
	answer();
	await expect.poll(() => accountMenu(page)).toMatch(/barbara@example\.com/);
});

test('a project’s page and an item wait for who the reader is, rather than call their work someone else’s', async ({
	page,
	context,
}) => {
	await signIn(context, person('Annotator'));
	for (const [path, waiting, then] of [
		['/projects/pages/tasks/pages-t1', 'Reading the item…', 'Labeling'],
		['/projects', 'Waiting for the annotator, which has not answered yet…', 'Pages'],
	] as const) {
		const { promise: held, resolve: answer } = Promise.withResolvers<void>();
		await page.route('**/api/annotator/me', async (route) => {
			await held;
			await route.fallback();
		});
		await page.goto(path);
		await expect.poll(() => accountMenu(page)).toContain('Not known yet');
		await expect(page.getByText(waiting)).toBeVisible();
		await expect(page.getByRole('heading', { name: /Browsing/ })).toHaveCount(0);
		answer();
		await expect(page.getByRole('main').getByText(then, { exact: true }).first()).toBeVisible();
		await page.unroute('**/api/annotator/me');
	}
});

test('an item says that who the reader is could not be read, and opens as theirs when asked again', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(500, /\/api\/annotator\/me$/, 'the test has the annotator fail to say');
	await signIn(context, person('Annotator'));
	await page.route('**/api/annotator/me', (route) =>
		route.fulfill({ status: 500, json: { detail: 'the annotator failed' } }),
	);
	await page.goto('/projects/pages/tasks/pages-t1');
	const main = page.getByRole('main');
	await expect(main.getByText('Who you are to this project could not be read.')).toBeVisible();
	await page.unroute('**/api/annotator/me');
	const held = Promise.withResolvers<void>();
	await page.route('**/api/annotator/me', async (route) => {
		await held.promise;
		await route.fallback();
	});
	await main.getByRole('button', { name: 'Try again' }).click();
	await expect(main.getByText('Reading the item…')).toBeVisible();
	held.resolve();
	await expect(main.getByText('Labeling', { exact: true }).first()).toBeVisible();
	expect(await accountMenu(page)).toMatch(/annotator@example\.com/);
});

test('an answer of who the reader is that comes while the page is still being opened is shown once it is', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	const me = Promise.withResolvers<void>();
	const facts = Promise.withResolvers<void>();
	await page.route('**/api/annotator/me', async (route) => {
		await me.promise;
		await route.fallback();
	});
	await page.route(/\/api\/datasets\/lake[^/]*letters(\?|$)/, async (route) => {
		await facts.promise;
		await route.fallback();
	});
	// The dataset's facts are asked for once the page has stopped waiting for the annotator.
	const asked = page.waitForRequest(/\/api\/datasets\/lake[^/]*letters(\?|$)/);
	await page.goto('/datasets/lake~acme$letters');
	await asked;
	const answered = page.waitForResponse('**/api/annotator/me');
	me.resolve();
	await (await answered).finished();
	facts.resolve();
	await expect(page.getByRole('region', { name: 'Status', exact: true })).toBeVisible();
	await expect.poll(() => accountMenu(page)).toMatch(/barbara@example\.com/);
});

test('a page whose reads take long says it is being opened, from another page and as the first one', async ({
	page,
	context,
}) => {
	await signIn(context, person('Barbara'));
	await page.goto('/datasets');
	const holding = async () => {
		const { promise: held, resolve: answer } = Promise.withResolvers<void>();
		await page.route('**/api/viewer/api/datasets/lake~acme%24letters', async (route) => {
			await held;
			await route.fallback();
		});
		return answer;
	};
	let answer = await holding();
	await page.getByRole('main').getByRole('link', { name: 'Letters' }).first().click();
	await expect(page.getByRole('status').getByText('Opening Letters…')).toBeVisible();
	answer();
	await expect(page.getByRole('region', { name: 'Results' })).toBeVisible();
	await expect(page.getByText('Opening Letters…')).toHaveCount(0);

	// The first page: its own document before the app has read its settings, then the way back from the sign-in.
	const settings = Promise.withResolvers<void>();
	await page.route('**/config.json', async (route) => {
		await settings.promise;
		await route.fallback();
	});
	answer = await holding();
	await page.reload();
	await expect(page.getByText('Opening the workbench…')).toBeVisible();
	settings.resolve();
	await expect(page.getByRole('heading', { name: 'Opening the workbench' })).toBeVisible();
	await expect(page.getByText('Opening the workbench…')).toBeHidden();
	answer();
	await expect(page.getByRole('region', { name: 'Results' })).toBeVisible();
});

test('a /config.json the app cannot use is a 503 that says why, and calls no service', async ({
	consoleGuard,
	page,
}) => {
	consoleGuard.allowUncaught(
		null,
		'the test serves an unusable /config.json; SvelteKit 3.2 rethrows the root layout’s 503 after drawing its static error page (runtime/client/client.js:1742)',
	);
	const services: string[] = [];
	page.on('request', (req) => {
		if (req.url().includes('/api/')) services.push(req.url());
	});
	await page.route('**/config.json', (route) => route.fulfill({ json: { issuer: 1 } }));

	await page.goto('/datasets');

	await expect(
		page.getByText(/Sign-in is not configured: \/config\.json is malformed/),
	).toBeVisible();
	await expect(page.getByText('503')).toBeVisible();
	expect(services).toEqual([]);
});

test('a theme and mode picked in the account menu are applied, kept, and on the page before the app runs', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_FAILED',
		/\/_app\//,
		'the test aborts every request for the app’s code, to show the boot script alone applies the theme',
	);
	consoleGuard.allowUncaught(
		/^Failed to fetch dynamically imported module: /,
		'the same: the app’s entry is refused on purpose',
	);
	await signIn(context, person('Ada'));
	await page.goto('/datasets');
	const html = page.locator('html');
	// A first visit opens dark in the default theme.
	await expect(html).toHaveClass(/dark/);
	await expect(html).toHaveAttribute('data-theme', 'ink');

	await page.getByRole('button', { name: 'Account' }).click();
	await page.getByRole('menuitemradio', { name: 'Fjord' }).click();
	await page.getByRole('menuitemradio', { name: 'Light' }).click();
	await expect(page.getByRole('menuitemradio', { name: 'Light' })).toHaveAttribute(
		'aria-checked',
		'true',
	);
	await expect(html).toHaveAttribute('data-theme', 'fjord');
	await expect(html).not.toHaveClass(/dark/);
	await page.keyboard.press('Escape');

	// Kept across a reload, and applied by the boot script alone: with the app's code refused, the page still has it.
	await page.route('**/_app/**', (route) => route.abort());
	await page.reload();
	await expect(html).toHaveAttribute('data-theme', 'fjord');
	await expect(html).not.toHaveClass(/dark/);

	// A record that is not one the app writes sets nothing it does not name: an unknown theme is the default, a stored
	// token is ignored, and the record is written back clean.
	await page.evaluate(() =>
		localStorage.setItem(
			'workbench-appearance',
			JSON.stringify({ mode: 'dark', theme: '"><script>', vars: { '--background': 'red' } }),
		),
	);
	await page.reload();
	await expect(html).toHaveAttribute('data-theme', 'ink');
	await expect(html).toHaveClass(/dark/);
	expect(
		await html.evaluate((el) => getComputedStyle(el).getPropertyValue('--background')),
	).not.toBe('red');
	expect(await html.evaluate((el) => el.getAttribute('style') ?? '')).not.toContain('--background');
	expect(
		JSON.parse((await page.evaluate(() => localStorage.getItem('workbench-appearance'))) ?? '{}'),
	).toEqual({
		v: 2,
		theme: 'ink',
		mode: 'dark',
		accent: null,
	});
	await page.unroute('**/_app/**');
});

test('the system mode follows the system, and an accent too light to read is corrected and says so', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.emulateMedia({ colorScheme: 'light' });
	await page.goto('/datasets');
	const html = page.locator('html');
	await page.getByRole('button', { name: 'Account' }).click();
	await page.getByRole('menuitemradio', { name: 'System' }).click();
	await expect(html).not.toHaveClass(/dark/);
	await page.emulateMedia({ colorScheme: 'dark' });
	await expect(html).toHaveClass(/dark/);
	await page.emulateMedia({ colorScheme: 'light' });
	await expect(html).not.toHaveClass(/dark/);

	// A pale yellow cannot carry text on a light page: it is darkened until the accent and the text on it read.
	await page.getByRole('menuitem', { name: /Accent colour/ }).click();
	const dialog = page.getByRole('dialog', { name: 'Accent colour' });
	await dialog.getByRole('textbox', { name: 'Hex' }).fill('#ffe94d');
	await expect(dialog.getByTestId('accent-report')).toContainText('Light: darkened');
	await expect(html).toHaveAttribute('style', /--accent-l-light/);
	const done = dialog.getByRole('button', { name: 'Done' });
	expect(await textContrast(done)).toBeGreaterThanOrEqual(4.5);
	await done.click();
	await page.emulateMedia({ colorScheme: 'dark' });
	await expect(html).toHaveClass(/dark/);
	await page.getByRole('button', { name: 'Account' }).click();
	await page.getByRole('menuitem', { name: /Accent colour/ }).click();
	expect(await textContrast(dialog.getByRole('button', { name: 'Done' }))).toBeGreaterThanOrEqual(
		4.5,
	);
});

test('an accent reads as text on every surface the theme paints and on its own tints, for every theme and any colour', async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	await signIn(context, person('Ada'));
	await page.goto('/datasets');
	const settled = page.getByRole('heading', { name: 'Datasets', level: 1 });
	await expect(settled).toBeVisible();
	// The themes' own accents, then colours chosen to fail: too light, too dark, no hue, the extremes.
	const accents = [null, '#ff00ff', '#ffe94d', '#888888', '#0000ff', '#000000', '#ffffff'];
	const table: Record<string, unknown>[] = [];
	const failures: string[] = [];
	for (const theme of THEME_IDS) {
		for (const accent of accents) {
			await page.evaluate(
				(record) => localStorage.setItem('workbench-appearance', record),
				JSON.stringify({ v: 2, theme, mode: 'light', accent }),
			);
			// A reload signs in again (the session lives in the page): wait for the page it lands on.
			await page.reload();
			await expect(settled).toBeVisible();
			await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
			if (accent) await expect(page.locator('html')).toHaveAttribute('style', /--accent-h/);
			const measured = await accentOnSurfaces(page, ACCENT_SURFACES, ACCENT_TINTS);
			table.push({ theme, accent: accent ?? 'theme', ...measured });
			for (const [mode, m] of Object.entries(measured)) {
				if (m.onSurfaces < 4.5)
					failures.push(`${theme} ${accent} ${mode}: ${m.onSurfaces} on ${m.worst}`);
				if (m.textOnAccent < 4.5)
					failures.push(`${theme} ${accent} ${mode}: text on it ${m.textOnAccent}`);
			}
		}
	}
	await test.info().attach('accent-on-surfaces.json', {
		body: JSON.stringify(table),
		contentType: 'application/json',
	});
	expect(failures).toEqual([]);
});
