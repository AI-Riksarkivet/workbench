import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { answerBytes, likeTable, rowsOf, tablesOf } from './arrow-answer';
import { textContrast } from './contrast';
import { serveRecording } from './recording';
import { animationFrames, callsOf, expect, test, person, signIn } from './session';
import { EDGE } from './ports';
import { dockGroups, footer, openMore, shown, toolbar } from './panel';
import { versionAt } from './table-at';
import { popOut } from './popout';
import { png } from './png';

// The explorer's features on the dataset page, on the built app: browsing before a search, the three
// layouts, saved views, a topic link, the keyboard, and the states a reader meets
// when a read fails or a dataset is not there.

const results = (page: Page) => page.getByRole('list', { name: 'Search results' });

/** The letters' Results filling the page. With no map beside it, nothing waits for the first one to be drawn, which the
 *  suite's software adapter took over 5 s for on a loaded host (measured 2026-12-22), the page standing still meanwhile. */
const RESULTS_ALONE = '/datasets/lake~acme%24letters?max=results';

async function searchFor(page: Page, q: string): Promise<void> {
	await page.getByRole('searchbox').fill(q);
	await page.getByRole('button', { name: 'Search', exact: true }).click();
}

test('before a search the dataset’s documents are browsed, and one opens in the player @journey-open', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');

	const documents = page.getByRole('list', { name: 'Documents' });
	// The Results panel's footer says what is listed; no line above the list counts it.
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await expect(page.getByText(/^Browsing/)).toHaveCount(0);
	await expect(documents.getByRole('listitem')).toHaveCount(3);
	// Each row carries its preview and its metadata with the label that says what the value is.
	const first = documents.getByRole('listitem').first();
	await expect(first).toContainText('Collection Letters');
	await expect
		.poll(() => first.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
		.toBeGreaterThan(0);
	await documents.getByRole('button', { name: /A map of the harbour/ }).click();

	// The player names what it opened (the picture itself is the WebGPU project's, `player.spec.ts`).
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('heading', { name: 'A map of the harbour' })).toBeVisible();
	// Its header says where in the item the reader is; the Player has no footer to say it again.
	await expect(footer(page, 'Player')).toHaveCount(0);
});

/** The dock's groups on a dataset never arranged: its results, and its views beside them. */
const UNARRANGED = [['Results'], ['Atlas', 'Graph', 'Tree']];
const INSPECTED = [...UNARRANGED, ['Player', 'Values', 'Similar']];

test('a hit opens the inspector on the right with Player in front, the focus left on the hit; the tab the reader chose stays, and closed it opens again on the next selection', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	await searchFor(page, 'harbour');
	// Nothing on the page waits for a choice until one is made.
	await expect.poll(() => dockGroups(page)).toEqual(UNARRANGED);

	const twelve = results(page).getByRole('button', { name: /counted twelve/ });
	await twelve.focus();
	await page.keyboard.press('Enter');
	await expect.poll(() => dockGroups(page)).toEqual(INSPECTED);
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('heading', { name: 'A letter from the harbour' })).toBeVisible();
	await expect(twelve).toBeFocused();
	await expect(page).toHaveURL(/row=letter-001&row=1/);

	// On Row, the next hit shows in Row.
	await page.getByRole('tab', { name: /^Values/ }).click();
	const row = page.getByRole('region', { name: 'Values', exact: true });
	await expect(row).toContainText('The harbour master counted twelve.');
	const soundings = results(page).getByRole('button', { name: /Soundings along the harbour/ });
	await soundings.click();
	await expect(row).toContainText('Soundings along the harbour mouth.');
	await expect(player).toHaveCount(0);

	// Its own button closes both tabs, and the address names no row a reload would open it on.
	await page.getByRole('button', { name: 'Close the inspector' }).click();
	await expect.poll(() => dockGroups(page)).toEqual(UNARRANGED);
	await expect(page).not.toHaveURL(/row=/);
	await expect(page.locator('[data-dock-panel="results"]')).toBeFocused();
	// The same hit again: it opens where it stood, on the tab it was closed on.
	await soundings.click();
	await expect.poll(() => dockGroups(page)).toEqual(INSPECTED);
	await expect(row).toContainText('Soundings along the harbour mouth.');
});

test('the Similar tab asks for the items nearest the one selected only once it is in front, opens one in the inspector and stays on the item it was asked of until the reader asks of the new one', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	const asked: string[][] = [];
	page.on('request', (req) => {
		const url = new URL(req.url());
		if (!url.pathname.endsWith('/api/neighbours')) return;
		asked.push(url.searchParams.getAll('key'));
		expect(url.searchParams.getAll('at')).toContain(`chunks@${versionAt(3)}`);
	});
	await page.goto('/datasets/lake~acme%24letters');
	await searchFor(page, 'harbour');
	const hit = (name: RegExp) => results(page).getByRole('button', { name });
	await hit(/came into the harbour at dawn/).click();
	await expect(page.getByTestId('viewer-title')).toHaveText('A letter from the harbour');
	expect(asked).toEqual([]);

	await page.getByRole('tab', { name: /^Similar/ }).click();
	const panel = page.getByRole('region', { name: 'Similar', exact: true });
	const listed = panel.getByRole('list', { name: 'Nearest items, nearest first' });
	await expect(listed.getByRole('button')).toHaveText([
		/A letter from the harbour · page 2.*counted twelve.*Cosine distance 0\.250/s,
		/A letter about the harvest · page 1.*late this year.*Cosine distance 0\.500/s,
	]);
	await expect(shown(page, 'Similar')).toHaveText('2 nearest · cosine distance');
	await expect(
		footer(page, 'Similar').getByRole('button', { name: 'Send 2 items to a project' }),
	).toBeEnabled();
	expect(asked).toEqual([['letter-001', '0']]);

	// One of them opened: the inspector and the address are about it, and the list stays.
	await listed.getByRole('button', { name: /about the harvest/ }).click();
	await expect(page).toHaveURL(/row=letter-002&row=0/);
	await expect(listed.getByRole('button', { pressed: true })).toHaveText(/about the harvest/);
	await expect(listed.getByRole('button')).toHaveCount(2);
	expect(asked).toHaveLength(1);
	await panel.getByRole('button', { name: 'Nearest to the open item' }).click();
	await expect(listed.getByRole('button').first()).toHaveText(/A map of the harbour/);
	expect(asked).toEqual([
		['letter-001', '0'],
		['letter-002', '0'],
	]);

	// A hit the list does not hold is asked of as it is selected.
	await hit(/counted twelve/).click();
	await expect(listed.getByRole('button').first()).toHaveText(/about the harvest/);
	expect(asked.at(-1)).toEqual(['letter-001', '1']);
});

test('the Row tab lists each value of a described hit’s row with its type and copies it, read at the versions the page reads', async ({
	page,
	context,
}) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await signIn(context, person('Grace'));
	const asked = page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/api/row'));
	await page.goto('/datasets/lake~acme%24letters?q=harbour&row=letter-001&row=1&panel=row');

	const row = page.getByRole('region', { name: 'Values', exact: true });
	const params = new URL((await asked).url()).searchParams;
	expect(params.getAll('key')).toEqual(['letter-001', '1']);
	expect(params.getAll('at')).toContain(`chunks@${versionAt(3)}`);
	await expect(shown(page, 'Values')).toHaveText('Page 2 of 2 in Player · chunks, row id 1');
	// Each type in the short words the schema's cards have for it, the whole of it the tooltip.
	await expect(row.getByRole('term')).toHaveText([
		/doc_id\s*text/,
		/chunk_id\s*whole number/,
		/title\s*text/,
		/caption\s*text/,
		/text\s*text/,
		/transcriber\s*text/,
		/embedding\s*vector 8/,
	]);
	await expect(row.getByTitle('fixed_size_list<item: float>[8]')).toHaveText('vector 8');
	const copied = (): Promise<string> => page.evaluate(() => navigator.clipboard.readText());
	await row.getByRole('button', { name: 'Copy text', exact: true }).click();
	await expect(row.getByRole('button', { name: 'Copied text', exact: true })).toBeVisible();
	expect(await copied()).toBe('The harbour master counted twelve.');
	// A value cut short says so, and so does its copy, which is of what is shown.
	const vector = '[1.000, 0.500, 0.250, 0.000, 0.000, 0.000, …] · 8d';
	await expect(row.getByRole('definition').last()).toHaveText(
		new RegExp(`^\\s*${RegExp.escape(vector)}\\s*Shown: the first 6 of 8 values\\s*$`),
	);
	await row
		.getByRole('button', { name: 'Copy embedding as shown, the first 6 of 8 values' })
		.click();
	expect(await copied()).toBe(vector);
	// Nothing to copy of a null.
	await expect(row.getByRole('definition').nth(5)).toHaveText('null');
	await expect(row.getByRole('button', { name: /^Cop(y|ied) / })).toHaveCount(6);
});

test('a link to an item the dataset does not have says so in the Player, in Row and in Similar, with nothing to try again; one to a page its document does not have says that', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/viewer\/api\/(row|document|neighbours)\?/,
		'the test opens an item the dataset does not have',
	);
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?row=letter-404&row=0&panel=player');
	const said =
		'This dataset has nothing named “letter-404, 0”. The link may be mistyped, or the item may have been removed.';
	for (const tab of ['Player', 'Values', 'Similar']) {
		await page.getByRole('tab', { name: tab, exact: true }).click();
		const panel = page.getByRole('region', { name: tab, exact: true });
		await expect(panel.getByRole('alert')).toHaveText('No such item');
		await expect(panel.getByText(said)).toBeVisible();
		await expect(panel.getByRole('button', { name: 'Try again' })).toHaveCount(0);
	}

	await page.goto('/datasets/lake~acme%24letters?row=letter-001&row=99&panel=player');
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('heading', { name: 'A letter from the harbour' })).toBeVisible();
	for (const tab of ['Player', 'Values', 'Similar']) {
		await page.getByRole('tab', { name: tab, exact: true }).click();
		const panel = page.getByRole('region', { name: tab, exact: true });
		await expect(panel.getByRole('alert')).toHaveText('No such page');
		await expect(
			panel.getByText('This document has nothing named “letter-001, 99”.'),
		).toBeVisible();
		await expect(panel.getByRole('button', { name: 'Try again' })).toHaveCount(0);
	}
});

test('a page turned in the Player is the row Row shows, its footer saying so', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters?q=harbour&row=letter-001&row=1');
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByText('Page 2 of 2')).toBeVisible();
	await player.getByRole('button', { name: 'Previous page' }).click();
	await expect(player.getByText('Page 1 of 2')).toBeVisible();

	await page.getByRole('tab', { name: /^Values/ }).click();
	const row = page.getByRole('region', { name: 'Values', exact: true });
	await expect(row).toContainText('The ships came into the harbour at dawn.');
	await expect(shown(page, 'Values')).toHaveText('Page 1 of 2 in Player · chunks, row id 0');
	// Another hit selected: Row follows it, from its own page.
	await results(page)
		.getByRole('button', { name: /Soundings along the harbour/ })
		.click();
	await expect(row).toContainText('Soundings along the harbour mouth.');
	await expect(shown(page, 'Values')).toHaveText('Page 1 of 1 in Player · chunks, row id 3');
});

test('a dataset whose items are texts opens the inspector on Row, its Player showing the text, and Row on the selected row says so', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24memos');
	await page
		.getByRole('list', { name: 'Search results' })
		.getByRole('button', { name: /Line 2:/ })
		.first()
		.click();
	await expect.poll(() => dockGroups(page)).toEqual([['Results'], ['Player', 'Values']]);
	await expect(page.getByRole('tab', { name: /^Values/ })).toHaveAttribute('aria-selected', 'true');
	const row = page.getByRole('region', { name: 'Values', exact: true });
	await expect(row).toContainText('Line 2: the harbour master writes of salt and grain.');
	await expect(shown(page, 'Values')).toHaveText('memos, row id 1');
	await page.getByRole('tab', { name: /^Player/ }).click();
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('region', { name: 'Text of Memo 1' })).toHaveText(
		'Line 2: the harbour master writes of salt and grain.',
	);
});

test('a value copied in a popped-out Row is on the clipboard, as the window holding it has the focus', async ({
	page,
	context,
}) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters?q=harbour&row=letter-001&row=1&panel=row');
	await expect(page.getByRole('region', { name: 'Values', exact: true })).toContainText(
		'The harbour master counted twelve.',
	);
	const window = await popOut(page, 'Values');
	const row = window.getByRole('region', { name: 'Values', exact: true });
	await expect(row).toContainText('The harbour master counted twelve.');
	// The popout has the focus and the page that opened it has not, whose clipboard then refuses a write, as Chromium's
	// does (`NotAllowedError: Document is not focused`, seen with focus emulation off). The suite's browser keeps every
	// page focused, so the refusal is stood in for on the opener.
	await page.evaluate(() => {
		navigator.clipboard.writeText = () =>
			Promise.reject(new DOMException('Document is not focused.', 'NotAllowedError'));
	});
	await row.getByRole('button', { name: 'Copy text', exact: true }).click();
	await expect(row.getByRole('button', { name: 'Copied text', exact: true })).toBeVisible();
	expect(await window.evaluate(() => navigator.clipboard.readText())).toBe(
		'The harbour master counted twelve.',
	);
});

test('an arrangement a person stored opens without its empty inspector, which the next item opened brings back as it stood, and Escape puts away', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets/lake~acme%24letters');
	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A map of the harbour/ })
		.click();
	await page.getByRole('button', { name: 'Close Values' }).click();
	await page.getByRole('button', { name: 'Close Similar' }).click();
	const arranged = [...UNARRANGED, ['Player']];
	await expect.poll(() => dockGroups(page)).toEqual(arranged);

	// Another visit, by the dataset's own address.
	await page.goto('/datasets/lake~acme%24letters');
	const harvest = page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A letter about the harvest/ });
	await expect(harvest).toBeVisible();
	expect(await dockGroups(page)).toEqual(UNARRANGED);
	await harvest.click();
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('heading', { name: 'A letter about the harvest' })).toBeVisible();
	await expect.poll(() => dockGroups(page)).toEqual(arranged);

	await page.keyboard.press('Escape');
	await expect.poll(() => dockGroups(page)).toEqual(UNARRANGED);
});

test('an item stays open in the Player while something else is searched for, and until another is opened', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	await page.goto('/datasets/lake~acme%24letters');
	await searchFor(page, 'harbour');
	await results(page)
		.getByRole('button', { name: /The harbour master counted twelve/ })
		.click();
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByText('Page 2 of 2')).toBeVisible();

	await searchFor(page, 'harvest');
	await expect(results(page).getByRole('button', { name: /The harvest was late/ })).toBeVisible();
	await expect(results(page).getByRole('button', { name: /counted twelve/ })).toHaveCount(0);
	await expect(player.getByRole('heading', { name: 'A letter from the harbour' })).toBeVisible();
	await expect(player.getByText('Page 2 of 2')).toBeVisible();
	await expect(page).toHaveURL(/q=harvest.*row=letter-001&row=1/);

	await results(page)
		.getByRole('button', { name: /The harvest was late/ })
		.click();
	await expect(player.getByRole('heading', { name: 'A letter about the harvest' })).toBeVisible();
});

test('a recording whose media and transcript both fail says so, and one Try again brings both back', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		500,
		/\/api\/viewer\/api\/(signed-media|doc-chunks)/,
		'the test fails the media and the transcript reads with a 500',
	);
	consoleGuard.allowRefusal(
		404,
		/\/api\/viewer\/api\/datasets\/[^/]+\/documents\/(peaks|spectrogram)/,
		'the test reads a document as a recording, for which the stand-in has no waveform and no spectrogram',
	);
	await signIn(context, person('Ada'));
	// The stand-in's dataset as a timed recording with a transcript.
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/descriptor(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		body.declared.document.kind = 'audio';
		body.declared.time = { start: 'start', end: 'end' };
		body.declared.capabilities = { ...body.declared.capabilities, alignments: 'chunks.alignments' };
		await route.fulfill({ response: answer, json: body });
	});
	const failing = [/\/api\/viewer\/api\/signed-media(\?.*)?$/, /\/api\/viewer\/api\/doc-chunks/];
	for (const pattern of failing)
		await page.route(pattern, (route) =>
			route.fulfill({ status: 500, json: { detail: 'Internal Server Error' } }),
		);
	await page.goto('/datasets/lake~acme%24letters');
	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A map of the harbour/ })
		.click();

	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('alert')).toHaveText("This item's media could not be loaded.");
	await expect(player.locator('audio')).toHaveCount(0);

	for (const pattern of failing) await page.unroute(pattern);
	await serveRecording(page);
	await player.getByRole('button', { name: 'Try again' }).click();
	await expect(player.locator('audio')).toHaveAttribute('src', /\/api\/signed-media\//);
	await expect(player.getByRole('alert')).toHaveCount(0);
	await expect(player.getByRole('region', { name: 'Transcript' })).toBeVisible();
});

test("a diarized recording's Speakers tab names it a recording", async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/viewer\/api\/datasets\/[^/]+\/documents\/(peaks|spectrogram)/,
		'the test reads a document as a recording, for which the stand-in has no waveform and no spectrogram',
	);
	await signIn(context, person('Ada'));
	// The stand-in's letters as a diarized recording.
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/descriptor(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		body.declared.document.kind = 'audio';
		body.declared.capabilities = { ...body.declared.capabilities, diarization: 'turns' };
		await route.fulfill({ response: answer, json: body });
	});
	await page.goto('/datasets/lake~acme%24letters');

	await page
		.getByRole('list', { name: 'Documents' })
		.getByRole('button', { name: /A map of the harbour/ })
		.click();
	const player = page.getByRole('region', { name: 'Player' });
	await player.getByRole('button', { name: 'Speakers' }).click();
	// A recording is named a recording, not a video.
	await expect(player.getByText('No speaker turns for this recording.')).toBeVisible();
});

for (const { kind, shows } of [
	{ kind: null, shows: "the document's image" },
	{ kind: 'audio', shows: 'its words alone, no empty box' },
] as const) {
	test(`with no thumbnail declared, a ${kind ?? 'still-image'} document's tile shows ${shows}`, async ({
		page,
		context,
	}) => {
		await signIn(context, person('Ada'));
		// The stand-in's dataset as one that declares no thumbnail (and, for the second case, holds audio).
		await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/descriptor(\?|$)/, async (route) => {
			const answer = await route.fetch();
			const body = await answer.json();
			delete body.declared.document.thumbnail;
			if (kind) body.declared.document.kind = kind;
			await route.fulfill({ response: answer, json: body });
		});
		await page.goto('/datasets/lake~acme%24letters');
		await page.getByRole('button', { name: 'Grid', exact: true }).click();

		const tiles = page.getByRole('list', { name: 'Documents' }).getByRole('listitem');
		await expect(tiles).toHaveCount(3);
		if (kind === 'audio') {
			await expect(tiles.first()).toContainText('A letter from the harbour');
			await expect(tiles.locator('img, [role="img"]')).toHaveCount(0);
		} else {
			const image = tiles.first().locator('img');
			await expect
				.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
				.toBeGreaterThan(0);
		}
	});
}

test('an item with no title is headed by its caption, in the results and in the Player, which says it once', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	// The stand-in's rows with no title anywhere, each with a caption of its own.
	await page.route(/\/api\/(viewer|search)\/api\//, async (route) => {
		const answer = await route.fetch();
		if (!answer.headers()['content-type']?.includes('arrow'))
			return route.fulfill({ response: answer });
		const tables = tablesOf(new Uint8Array(await answer.body())).map((table) =>
			table.getChild('title') && table.getChild('doc_id')
				? likeTable(
						table,
						rowsOf(table).map((row) => ({
							...row,
							title: null,
							caption: `The view from ${String(row.doc_id)}`,
						})),
					)
				: table,
		);
		await route.fulfill({ response: answer, body: Buffer.from(answerBytes(...tables)) });
	});
	await page.goto('/datasets/lake~acme%24letters');
	await searchFor(page, 'harbour');
	const hit = results(page)
		.getByRole('button', { name: /The view from letter-001/ })
		.first();
	await hit.click();
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByTestId('viewer-title')).toHaveText('The view from letter-001');
	await player.getByRole('button', { name: 'Details' }).click();
	await expect(player.getByRole('term').filter({ hasText: 'Collection' })).toBeVisible();
	await expect(player.getByRole('term').filter({ hasText: 'Caption' })).toHaveCount(0);
});

test('the hits are a list, a grid or a table, and a still-image dataset offers no clip to play', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto('/datasets/lake~acme%24letters');
	await searchFor(page, 'harbour');
	await expect(results(page).getByRole('listitem')).toHaveCount(3);

	await page.getByRole('button', { name: 'Grid', exact: true }).click();
	await expect(results(page).getByRole('listitem')).toHaveCount(3);
	await expect(page.getByRole('button', { name: 'Play clip' })).toHaveCount(0);

	await page.getByRole('button', { name: 'Table', exact: true }).click();
	const table = page.getByRole('table');
	const heads = (): Promise<(string | null)[]> =>
		table.getByRole('columnheader').evaluateAll((all) => all.map((th) => th.ariaLabel));
	const standing = ['Thumb', 'Title', 'Text', 'Relevance', 'Collection', 'Caption'];
	await expect.poll(heads).toEqual(standing);
	await expect(table.getByRole('cell', { name: 'Maps' })).toBeVisible();

	// The columns are the reader's to choose, and stand as chosen when the page is opened again.
	await page.getByRole('button', { name: 'Columns', exact: true }).click();
	const offered = page.getByRole('group', { name: 'Columns shown' });
	await offered.getByRole('button', { name: 'Relevance' }).click();
	await offered.getByRole('button', { name: 'Doc', exact: true }).click();
	const chosen = ['Thumb', 'Title', 'Text', 'Doc', 'Collection', 'Caption'];
	await expect.poll(heads).toEqual(chosen);
	// The last column shown stays: a table of none would show nothing of its rows.
	const pressed = offered.getByRole('button', { pressed: true });
	const before = await pressed.allInnerTexts();
	for (const name of before.slice(1))
		await offered.getByRole('button', { name, exact: true }).click();
	await expect(pressed).toHaveText([before[0]!]);
	await expect(pressed).toHaveAttribute('aria-disabled', 'true');
	await pressed.click({ force: true });
	await expect(pressed).toHaveText([before[0]!]);
	for (const name of before.slice(1))
		await offered.getByRole('button', { name, exact: true }).click();
	await page.reload();
	await page.getByRole('button', { name: 'Table', exact: true }).click();
	await expect.poll(heads).toEqual(chosen);
});

test('what a table says can be selected with the pointer, and only a press opens the row', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	const letters = '/datasets/lake~acme%24letters?panel=results';
	for (const [address, words, opens] of [
		[letters, 'Maps', 'Player'],
		[`${letters}&q=harbour`, 'Soundings along the harbour mouth.', 'Player'],
		['/datasets/archive~field%24survey', 'salt in the harbour', 'Values'],
	] as const) {
		await page.goto(address);
		if (opens === 'Player') await page.getByRole('button', { name: 'Table', exact: true }).click();
		const cell = page.getByRole('table').getByRole('cell', { name: words });
		// A hover waits for the table to stand still.
		await cell.hover({ position: { x: 1, y: 12 } });
		await page.mouse.down();
		await cell.hover({ position: { x: (await cell.boundingBox())!.width - 1, y: 12 } });
		await page.mouse.up();
		await animationFrames(page, 2);
		expect(await page.evaluate(() => getSelection()!.toString().trim())).toBe(words);
		const opened = page.getByRole('region', { name: opens, exact: true });
		await expect(opened).toHaveCount(0);
		await page.evaluate(() => getSelection()!.removeAllRanges());
		await cell.click();
		await expect(opened).toBeVisible();
	}
});

test('the results listed download as a CSV file as the table lists them, and nothing is asked for them', async ({
	page,
	context,
}) => {
	const who = person('Grace');
	await signIn(context, who);
	await page.goto('/datasets/lake~acme%24letters');
	await searchFor(page, 'harbour');
	await expect(shown(page, 'Results')).toHaveText('3 results in 2 documents');
	await page.getByRole('button', { name: 'Table', exact: true }).click();
	await page.getByRole('button', { name: 'Narrow', exact: true }).click();
	await page.getByRole('textbox', { name: 'Filter Collection' }).fill('maps');
	await expect(shown(page, 'Results')).toHaveText('1 of 3 rows listed');
	await openMore(page, 'Results');
	const before = (await callsOf(page, who)).length;
	const [file] = await Promise.all([
		page.waitForEvent('download'),
		page.getByRole('button', { name: 'Download CSV' }).click(),
	]);

	expect(file.suggestedFilename()).toBe('lake-acme-letters-chunks-v3-rows-1-1.csv');
	expect(await readFile(await file.path(), 'utf8')).toMatch(
		/^\u{FEFF}Title,Text,Relevance,Collection,Caption\r\nA map of the harbour,Soundings along the harbour mouth\.,\d\.\d{3},Maps,\r\n$/u,
	);
	expect((await callsOf(page, who)).length).toBe(before);
});

test('a saved search is kept for the person and applied again on another visit', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	await page.goto('/datasets/lake~acme%24letters');
	await searchFor(page, 'harvest');
	await expect(results(page).getByRole('listitem')).toHaveCount(1);

	await openMore(page, 'Results');
	await page.getByRole('button', { name: 'Saved searches', exact: true }).click();
	await page.getByLabel('Name of the search to save').fill('Harvest letters');
	await page.getByRole('button', { name: 'Save search' }).click();
	await page.keyboard.press('Escape');

	// A visit with nothing searched (the dataset's own address, not this search's link).
	await page.goto('/datasets/lake~acme%24letters');
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	// The trigger counts the searches kept for this dataset.
	await openMore(page, 'Results');
	await page.getByRole('button', { name: /^Saved searches\s*1$/ }).click();
	await page.getByRole('button', { name: 'Harvest letters', exact: true }).click();

	await expect(results(page).getByRole('listitem')).toHaveCount(1);
	await expect(page.getByRole('searchbox')).toHaveValue('harvest');
});

test('a phrase is offered where the text index can find one, and elsewhere the settings say why it is not', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ada'));
	const settings = async (dataset: string) => {
		await page.goto(`/datasets/${dataset}`);
		await openMore(page, 'Results');
		await page.getByRole('button', { name: 'Settings', exact: true }).click();
		await expect(page.getByRole('radio', { name: /^Fuzzy/ })).toBeVisible();
	};

	await settings('lake~acme%24letters');
	await expect(page.getByRole('radio', { name: /^Phrase/ })).toBeVisible();

	await settings('lake~acme%24maps');
	await expect(page.getByRole('radio', { name: /^Phrase/ })).toHaveCount(0);
	await expect(page.getByText(/its text index keeps no word positions/)).toBeVisible();
});

test('a topic link opens the page filtered to it, and the keyboard reaches the search and the player', async ({
	page,
	context,
}) => {
	await signIn(context, person('Margaret'));
	await page.goto('/datasets/lake~acme%24letters?topic=Maps');
	// A topic was a parameter of its own once: what a link of then names is not used, and is said.
	await expect(
		page.getByText(/^A filter was left out: a topic is chosen in the Tree/),
	).toBeVisible();
	await page.goto('/datasets/lake~acme%24letters?where=topic.eq.Maps');

	await expect(results(page).getByRole('listitem')).toHaveCount(1);
	await results(page)
		.getByRole('button', { name: /Soundings along the harbour/ })
		.click();
	const player = page.getByRole('region', { name: 'Player' });
	await expect(player.getByRole('heading', { name: 'A map of the harbour' })).toBeVisible();

	await page.keyboard.press('Escape');
	await expect(player).toHaveCount(0);
	await page.keyboard.press('/');
	await expect(page.getByRole('searchbox')).toBeFocused();

	// `/` is the dataset's search, not the first search box on the page: with the graph in front and the
	// results closed, it brings the results back and focuses their search.
	await page.getByRole('tab', { name: /^Graph/ }).click();
	await page.getByRole('button', { name: 'Close Results' }).click();
	await page.getByRole('combobox', { name: 'Search entities' }).blur();
	await page.keyboard.press('/');
	await expect(page.getByRole('searchbox', { name: /this dataset/ })).toBeFocused();
});

test('a failed search, a refused one, a dataset with nothing and a missing dataset each say so, and only the failed one offers to try again @journey-search', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/viewer\/api\/datasets\/lake~acme%24nope/,
		'the test opens a dataset that does not exist',
	);
	consoleGuard.allowRefusal(
		500,
		/\/api\/search\/api\/search/,
		'the test fails the search with a 500',
	);
	consoleGuard.allowRefusal(
		422,
		/\/api\/search\/api\/search/,
		'the test asks a number column for a word',
	);
	await signIn(context, person('Ada'));
	await page.goto(RESULTS_ALONE);
	await searchFor(page, 'fail');
	await expect(page.getByRole('alert')).toHaveText(
		'Search failed: the search index could not be read',
	);
	await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
	// A search that finds nothing says that the titles listed beside it were not searched, and names another way of
	// searching this dataset, which has words and no vectors.
	await searchFor(page, 'xylograph');
	await expect(page.locator('[data-dock-panel="results"]')).toContainText(
		/No results\s*Keyword reads the text, not the titles\. Try a fuzzy match style, under More, Settings\./,
	);

	// Every filter with a mistake in it is let go of, all said in one notice, and the rest stands.
	const where = ['ghost.eq.x', 'chunk_id.gte.soon', 'chunk_id.gt.0x10', 'chunk_id.lte.0'];
	await page.goto(
		`/datasets/lake~acme%24letters?q=harbour&${new URLSearchParams(where.map((one) => ['where', one]))}`,
	);
	await expect(page.getByText(/^Filters? w[a-z]+ left out/)).toHaveText(
		"Filters were left out: there is no column ghost; Chunk id holds whole numbers, and 'soon' is not one; Chunk id holds whole numbers, and '0x10' is not one.",
	);
	await expect(page.getByRole('alert')).toHaveCount(0);
	await expect(page).toHaveURL(/q=harbour.*where=chunk_id\.lte\.0/);
	await expect(page).not.toHaveURL(/soon/);

	await page.goto('/datasets/lake~acme%24notes');
	await expect(page.getByText('Not searchable', { exact: true })).toBeVisible();
	await expect(page.getByText('This dataset has no documents to browse.')).toBeVisible();
	await expect(page.getByRole('searchbox')).toHaveCount(0);

	await page.goto('/datasets/lake~acme%24nope');
	await expect(page.getByRole('alert')).toContainText('No dataset lake~acme$nope that you can see');
	await expect(page.getByRole('link', { name: 'All datasets' })).toBeVisible();
});

test('a browse the viewer cannot answer says why and offers to try again', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/viewer\/api\/documents/,
		'the test fails the browse with a 503',
	);
	await signIn(context, person('Broken'));
	await page.goto('/datasets/lake~acme%24letters');
	await expect(page.getByRole('alert')).toHaveText(
		'The documents could not be read: the documents table could not be opened',
	);
	await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
});

test('a filter narrows a search, lists what it finds with no search, and is kept by the address', async ({
	page,
	context,
}) => {
	await signIn(context, person('Grace'));
	await page.goto(RESULTS_ALONE);
	await searchFor(page, 'harbour');
	await expect(results(page).getByRole('listitem')).toHaveCount(3);
	const filters = toolbar(page, 'Results').getByRole('group', { name: 'Filters' });

	// A column's few values are offered with how many rows hold each, and one is picked at once.
	await filters.getByRole('button', { name: 'Filters' }).click();
	const form = page.getByRole('form', { name: 'Filter by a column' });
	await form.getByRole('combobox', { name: /^Column/ }).click();
	await page.getByRole('option', { name: /^Title/ }).click();
	await form.getByRole('button', { name: /^A map of the harbour\s*1$/ }).click();
	await expect(results(page).getByRole('listitem')).toHaveCount(1);
	await expect(results(page)).toContainText('Soundings along the harbour mouth.');
	await filters.getByRole('button', { name: /^Remove the filter/ }).click();
	await expect(results(page).getByRole('listitem')).toHaveCount(3);

	// A number is asked for from one value to another, with the least and the greatest there are said.
	await searchFor(page, '');
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await filters.getByRole('button', { name: 'Filters' }).click();
	await form.getByRole('combobox', { name: /^Column/ }).click();
	await page.getByRole('option', { name: /^Chunk id/ }).click();
	await expect(form.getByLabel('To')).toHaveAttribute('placeholder', '1');
	await form.getByLabel('From').fill('5');
	await form.getByLabel('To').fill('1');
	await expect(form.getByRole('status')).toHaveText('Nothing can match: From is more than To.');
	await expect(form.getByRole('button', { name: 'Add filter' })).toBeDisabled();
	await form.getByLabel('From').fill('0');
	await form.getByRole('button', { name: 'Add filter' }).click();
	await expect(shown(page, 'Results')).toHaveText('1–4 of 4 matching rows');

	// The two ends are one chip, changed together; a second filter of its column takes its place.
	const range = filters.getByRole('button', { name: 'Change the filter Chunk id 0 to 1' });
	await expect(filters.getByRole('button', { name: /^Filters/ })).toBeFocused();
	await range.focus();
	await range.press('Enter');
	await expect(form.getByRole('combobox', { name: /^Column/ })).toBeFocused();
	await expect(form.getByLabel('To')).toHaveValue('1');
	await page.keyboard.press('Escape');
	await expect(range).toBeFocused();
	await filters.getByRole('button', { name: /^Filters/ }).click();
	await form.getByRole('combobox', { name: /^Column/ }).click();
	await page.getByRole('option', { name: /^Chunk id/ }).click();
	await form.getByLabel('From').fill('1');
	await expect(form).toContainText('On already: Chunk id 0 to 1.');
	await form.getByRole('button', { name: 'Replace' }).click();
	await expect(shown(page, 'Results')).toHaveText('1–1 of 1 matching rows');
	await expect(results(page)).toContainText('The harbour master counted twelve.');

	await page.reload();
	await expect(shown(page, 'Results')).toHaveText('1–1 of 1 matching rows');
	const remove = filters.getByRole('button', { name: 'Remove the filter Chunk id ≥ 1' });
	await remove.focus();
	await remove.press('Enter');
	await expect(filters.getByRole('button', { name: 'Filters' })).toBeFocused();
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');
	await expect(page).not.toHaveURL(/where=/);
});

test('a search with a picture asks the dataset on the page, at the versions the page reads, for the phrase its settings ask for', async ({
	page,
	context,
}) => {
	await signIn(context, person('Hopper'));
	// The stand-in's letters, as a dataset whose pages a picture can be compared with.
	await page.route(
		/\/api\/viewer\/api\/datasets\/lake~acme%24letters\/descriptor(\?|$)/,
		async (route) => {
			const answer = await route.fetch();
			const body = (await answer.json()) as { declared: { search: Record<string, unknown> } };
			body.declared.search.vectors = {
				visual: { table: 'chunks', column: 'embedding', dim: 8, query_encoder: 'image' },
			};
			await route.fulfill({ response: answer, json: body });
		},
	);
	await page.goto(RESULTS_ALONE);
	await openMore(page, 'Results');
	await page.getByRole('button', { name: 'Settings', exact: true }).click();
	await page.getByRole('radio', { name: /^Phrase/ }).click();
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	const give = async (name: string, mimeType: string, buffer: Buffer): Promise<void> => {
		const chosen = page.waitForEvent('filechooser');
		await page.getByRole('button', { name: 'Image', exact: true }).click();
		await (await chosen).setFiles({ name, mimeType, buffer });
	};
	const refused = page.getByRole('alert').filter({ hasText: 'letter.pdf is no picture' });
	await give('letter.pdf', 'application/pdf', Buffer.from('%PDF-1.7'));
	await expect(refused).toBeVisible();
	// The browser draws no TIFF, so its name stands for it.
	await give('scan.tif', 'image/tiff', Buffer.from('II*'));
	await expect(page.getByLabel('scan.tif')).toBeVisible();
	await expect(refused).toHaveCount(0);
	await page.getByRole('button', { name: 'Remove image' }).click();
	await expect(page.getByRole('searchbox')).toBeFocused();
	await give('ship.png', 'image/png', Buffer.from(png(8, 8, () => [20, 60, 120])));
	// Refused, a file leaves the picture chosen before it, and what is said of it goes with the next search.
	const letter = await page.evaluateHandle(() => {
		const files = new DataTransfer();
		files.items.add(new File(['%PDF-1.7'], 'letter.pdf', { type: 'application/pdf' }));
		return files;
	});
	await page.getByRole('searchbox').dispatchEvent('drop', { dataTransfer: letter });
	await expect(refused).toBeVisible();

	const asked = page.waitForRequest(/\/api\/search\/api\/search(\?|$)/);
	await searchFor(page, 'harbour master');
	await expect(refused).toHaveCount(0);

	// The dataset with the words side by side holds one such line, and three with either word.
	await expect(results(page).getByRole('listitem')).toHaveText([
		/The harbour master counted twelve\./,
	]);
	const address = new URL((await asked).url()).searchParams;
	expect(address.get('dataset')).toBe('lake~acme$letters');
	expect(address.getAll('at')).toContain(`chunks@${versionAt(3)}`);
});

test('a thumbnail whose signed link expired is signed again and shown, not hidden', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_FAILED',
		/\/api\/viewer\/api\/signed-media\//,
		'the test aborts the first load of every image',
	);
	consoleGuard.allowRefusal(
		403,
		/\/api\/viewer\/api\/signed-media\//,
		'the test’s links serve two seconds, so a link the cards held when they mount again has expired',
	);
	const who = person('Ada');
	await signIn(context, who);
	// This person's links serve two seconds (the viewer allows ten and up; the stand-in shortens it so
	// the spec waits in real time: a faked browser clock would date every DPoP proof ahead of the
	// services' and be refused).
	await page.request.post(`${EDGE}/api/viewer/__ttl?sub=${encodeURIComponent(who.sub)}&seconds=2`);
	// The first loads of every image fail, so no expired link is in the document's image cache, which
	// serves a URL it holds whatever its link's life.
	await page.route('**/api/viewer/api/signed-media/*', (route) => route.abort());
	// Every link signed, as the viewer answered it.
	const signedLinks: string[] = [];
	page.on('response', async (response) => {
		if (
			response.request().method() !== 'POST' ||
			!new URL(response.url()).pathname.endsWith('/api/signed-media')
		)
			return;
		const answer = (await response.json().catch(() => null)) as {
			urls?: { url: string | null }[];
		} | null;
		for (const { url } of answer?.urls ?? []) if (url !== null) signedLinks.push(url);
	});
	await page.goto('/datasets/lake~acme%24letters');
	await searchFor(page, 'harbour');
	await page.getByRole('button', { name: 'Grid', exact: true }).click();
	await expect(results(page).getByRole('listitem')).toHaveCount(3);
	await page.unroute('**/api/viewer/api/signed-media/*');

	// Every link signed so far has expired; in another layout the cards mount again and ask for them.
	// The renewal answers a second late, as a busy viewer's may, so an expired link handed out would
	// fail before its replacement arrives.
	await expect
		.poll(
			async () => {
				const last = signedLinks.at(-1);
				return last === undefined
					? 0
					: (await page.request.get(`${EDGE}/api/viewer${last}`)).status();
			},
			{ message: 'the last link signed is refused as expired' },
		)
		.toBe(403);
	await page.route(/\/api\/viewer\/api\/signed-media(\?.*)?$/, async (route) => {
		await new Promise((done) => setTimeout(done, 1000));
		await route.continue();
	});
	await page.getByRole('button', { name: 'List', exact: true }).click();

	// Each of the three cards shows its thumbnail and its chunk's frame, every one an image again.
	const thumbnails = results(page).locator('img');
	await expect(thumbnails).toHaveCount(6);
	for (const thumbnail of await thumbnails.all()) {
		await expect(thumbnail).toBeVisible();
		await expect
			.poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
			.toBeGreaterThan(0);
	}
});

test('dark mode is readable: a search match on its highlight and the Search button each meet 4.5:1', async ({
	page,
	context,
}) => {
	await signIn(context, person('Margaret'));
	await page.addInitScript(() =>
		localStorage.setItem(
			'workbench-appearance',
			JSON.stringify({ v: 2, theme: 'ink', mode: 'dark', accent: null }),
		),
	);
	await page.goto('/datasets/lake~acme%24letters');
	await searchFor(page, 'harbour');
	const match = results(page).locator('mark').first();
	await expect(match).toBeVisible();

	const ratios = [
		await textContrast(match),
		await textContrast(page.getByRole('button', { name: 'Search', exact: true })),
	];
	expect(
		ratios.every((ratio) => ratio >= 4.5),
		`contrast ${ratios.map((r) => r.toFixed(2))}`,
	).toBe(true);
});

test('a dataset opened while another one is still loading is the one the page reads', async ({
	page,
	context,
}) => {
	await signIn(context, person('Edsger'));
	// The notes' descriptor answers late: by then the reader has gone on to the letters.
	let released: () => void = () => {};
	const late = new Promise<void>((done) => (released = done));
	await page.route(
		/\/api\/viewer\/api\/datasets\/lake~acme%24notes\/descriptor(\?|$)/,
		async (route) => {
			await late;
			await route.continue();
		},
	);
	await page.goto('/datasets');
	const datasets = page.getByRole('list', { name: 'Datasets in The lakehouse' });
	await datasets.getByRole('link', { name: /^Notes\b/ }).click();
	await datasets.getByRole('link', { name: /^Letters\b/ }).click();
	await expect(shown(page, 'Results')).toHaveText('1–3 of 3 documents');

	const landed = page.waitForResponse(/\/lake~acme%24notes\/descriptor(\?|$)/);
	const notesRead = page.waitForEvent('requestfinished', (request) =>
		new URL(request.url()).pathname.endsWith('/lake~acme%24notes/descriptor'),
	);
	released();
	await landed;
	// The late answer read and handled, a frame later, before the page is asked to read again.
	await notesRead;
	await animationFrames(page, 2);
	const asked = page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/api/search'));
	await page.getByRole('searchbox').fill('harbour');
	await page.getByRole('button', { name: 'Search', exact: true }).click();
	expect(new URL((await asked).url()).searchParams.get('dataset')).toBe('lake~acme$letters');
});
