import type { Page } from '@playwright/test';
import { footer, shown } from './panel';
import { EDGE } from './ports';
import { expect, person, signIn, test } from './session';
import { versionAt } from './table-at';

// A dataset read as it was: a table's versions and tags listed from the status bar and the Schema card, one of them opened,
// every panel reading at it, and the ways back to the latest.

const LETTERS = '/datasets/lake~acme%24letters';
const bar = (page: Page) => page.getByRole('region', { name: 'Status' });
const documents = (page: Page) =>
	page.getByRole('list', { name: 'Documents' }).getByRole('listitem');
const letter = (page: Page) => documents(page).filter({ hasText: 'A letter written since' });

/** Have a dataset's documents written once more: the letters' fourth version, which holds a fourth letter. */
async function writeOnce(
	page: Page,
	sub: string,
	dataset = 'lake~acme$letters',
	version = '4',
): Promise<void> {
	const wrote = new URLSearchParams({
		sub,
		dataset,
		table: 'documents',
		version,
	});
	await page.request.post(`${EDGE}/api/viewer/__write?${wrote}`);
}

/** Open the history of `table` from the bar's tables. */
async function openHistory(page: Page, table: string) {
	await bar(page)
		.getByRole('button', { name: /^Tables and versions/ })
		.click();
	const dialog = page.getByRole('dialog', { name: 'Tables and versions' });
	const history = dialog.getByRole('region', { name: `History of ${table}` });
	if (!(await history.isVisible())) await dialog.getByTitle(`History of ${table}`).click();
	return { dialog, history };
}

test('a table’s history opens the dataset as of one of its versions, which every panel reads at and the address reopens, and one press returns to the latest', async ({
	page,
	context,
}) => {
	const who = person('Ada');
	await signIn(context, who);
	await writeOnce(page, who.sub);
	await page.goto(LETTERS);
	await expect(letter(page)).toHaveCount(1);

	const { dialog, history } = await openHistory(page, 'documents');
	const versions = history.getByRole('list', { name: 'Versions of documents, newest first' });
	await expect(versions.getByRole('link')).toHaveText([
		/latest, version 4.*Rows added · 4 rows, 1 more · shown now.*loader.*nightly/s,
		/version 3.*Rows added · 3 rows, 1 more.*loader/s,
	]);
	await history.getByRole('button', { name: 'Older versions' }).click();
	await expect(versions.getByRole('link')).toHaveCount(5);
	await expect(versions.getByRole('link').nth(3)).toHaveText(
		/version 1.*Table created · 1 row.*Its writer was not recorded/s,
	);
	await expect(versions.getByRole('link').last()).toHaveText('first-delivery');

	const reads: string[][] = [];
	page.on('request', (req) => {
		const url = new URL(req.url());
		if (url.searchParams.has('at')) reads.push(url.searchParams.getAll('at'));
	});
	await versions.getByRole('link', { name: /version 3/ }).click();
	await expect(dialog).toHaveCount(0);
	await expect(bar(page)).toContainText(/As of 1 December 2026, \d\d:03: documents version 3/);
	await expect(documents(page)).toHaveCount(3);
	await expect(letter(page)).toHaveCount(0);
	expect(reads.length).toBeGreaterThan(0);
	for (const at of reads) expect(at).toContain(`documents@${versionAt(3)}`);
	await expect(page).toHaveURL(
		new RegExp(`asof=${RegExp.escape(encodeURIComponent(`documents@${versionAt(3)}`))}`),
	);

	// The address alone shows the same, and says what the latest is without asking for a Refresh.
	await page.reload();
	await expect(bar(page)).toContainText('documents version 3');
	await expect(documents(page)).toHaveCount(3);
	await expect(bar(page).getByRole('button', { name: 'Refresh' })).toHaveCount(0);

	await bar(page).getByRole('button', { name: 'Back to the latest' }).click();
	await expect(letter(page)).toHaveCount(1);
	await expect(page).not.toHaveURL(/asof=/);
	await expect(bar(page)).not.toContainText('As of');
	// The browser's Back is the way there again.
	await page.goBack();
	await expect(bar(page)).toContainText('documents version 3');
	await expect(documents(page)).toHaveCount(3);
});

test('the newest version of a table’s history opens on a page that reads an older one', async ({
	page,
	context,
}) => {
	const who = person('Ada');
	await signIn(context, who);
	await page.goto(LETTERS);
	await expect(documents(page)).toHaveCount(3);
	await writeOnce(page, who.sub);
	const { history } = await openHistory(page, 'documents');
	await history.getByRole('link', { name: /latest, version 4/ }).click();
	await expect(documents(page)).toHaveCount(4);
	await expect(page).not.toHaveURL(/asof=/);

	// From an older version shown, with a newer one written since the page last read the latest.
	const older = await openHistory(page, 'documents');
	await older.history.getByRole('link', { name: /version 3/ }).click();
	await expect(bar(page)).toContainText('documents version 3');
	await writeOnce(page, who.sub, 'lake~acme$letters', '5');
	const again = await openHistory(page, 'documents');
	await again.history.getByRole('link', { name: /latest, version 5/ }).click();
	await expect(page).not.toHaveURL(/asof=/);
	await expect(again.dialog).toHaveCount(0);
	const read = await openHistory(page, 'documents');
	await expect(read.history.getByRole('link', { name: /version 5.*shown now/ })).toBeVisible();
});

test('a search kept over a move between versions is asked again at each, and a page at an old version is told what the latest is, not to refresh', async ({
	page,
	context,
}) => {
	const who = person('Ada');
	await signIn(context, who);
	await writeOnce(page, who.sub);
	await page.clock.install();
	await page.goto(LETTERS);
	await page.getByRole('searchbox').first().fill('harbour');
	await page.getByRole('searchbox').first().press('Enter');
	await expect(shown(page, 'Results')).toContainText('results');
	await expect(page).toHaveURL(/q=harbour/);
	const searched = page.waitForRequest((req) =>
		new URL(req.url()).pathname.endsWith('/api/search'),
	);
	const { history } = await openHistory(page, 'documents');
	// A search made since the page was opened is part of a version's address too, opened in a tab of its own.
	await expect(history.getByRole('link', { name: /version 3/ })).toHaveAttribute(
		'href',
		/[?&]q=harbour.*&asof=documents%403/,
	);
	await history.getByRole('link', { name: /version 3/ }).click();
	expect(new URL((await searched).url()).searchParams.getAll('at')).toContain(
		`documents@${versionAt(3)}`,
	);
	await expect(page.getByRole('searchbox').first()).toHaveValue('harbour');
	await expect(footer(page, 'Results')).toBeVisible();

	const checked = page.waitForResponse((res) => res.url().endsWith('/versions'));
	await page.clock.runFor(6_000);
	await checked;
	const { dialog } = await openHistory(page, 'documents');
	await expect(dialog.getByTitle('History of documents')).toContainText(
		/version 3, latest 4\s+written \d+ \w+ \d{4}, /,
	);
	await expect(bar(page).getByRole('button', { name: 'Refresh' })).toHaveCount(0);
	await expect(bar(page)).not.toContainText('newer version');
});

test('a tag opens the dataset at the version it names, from the Schema card too, and one the table has no more is said by name with the way to the latest', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		410,
		/\/api\/viewer\/api\/datasets\//,
		'the address names a tag that is gone',
	);
	await signIn(context, person('Ada'));
	await page.goto(`${LETTERS}?panel=schema&max=schema`);
	await page.getByRole('button', { name: /^Version \d+ of documents: its history$/ }).click();
	const history = page.getByRole('dialog', { name: 'History of documents' });
	// The tag's version is further back than the page of versions listed.
	await history.getByRole('link', { name: 'first-delivery' }).click();
	await expect(bar(page)).toContainText('documents tag “first-delivery” (version 1)');
	await expect(page).toHaveURL(/asof=documents%40first-delivery/);

	await page.goto(`${LETTERS}?asof=documents%40reviewed`);
	await expect(page.getByRole('alert')).toHaveText('documents has no tag “reviewed” any more.');
	await page.getByRole('button', { name: 'Open the latest' }).click();
	await expect(documents(page)).toHaveCount(3);
	await expect(page).not.toHaveURL(/asof=/);

	// A version whose file is damaged is there, and is not called gone.
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\?.*asof=/, async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as object;
		await route.fulfill({
			response,
			json: { ...body, tag: undefined, version: 15, unreadable: true },
		});
	});
	await page.goto(`${LETTERS}?asof=documents%40reviewed`);
	await expect(page.getByRole('alert')).toHaveText('Version 15 of documents cannot be read.');
});

test('a plain table read as of an older version keeps the reader’s sort and open row, and says its source keeps no record of who wrote it', async ({
	page,
	context,
}) => {
	await signIn(context, person('Ken'));
	await page.goto('/datasets/archive~field%24survey');
	const rows = page.getByRole('region', { name: 'Rows' });
	const table = rows.getByRole('table');
	await rows.getByRole('button', { name: 'n', exact: true }).click();
	const sorted = table.getByRole('columnheader', { name: /^n integer$/ });
	await expect(sorted).toHaveAttribute('aria-sort', 'ascending');
	await table.getByRole('row', { name: /salt in the harbour/ }).click();
	const row = page.getByRole('region', { name: 'Values', exact: true });
	await expect(row).toContainText('salt in the harbour');

	const { history } = await openHistory(page, 'observations');
	await expect(history).toContainText('This source keeps no record of who wrote a version.');
	const reread = page.waitForRequest((req) => {
		const url = new URL(req.url());
		return url.pathname.endsWith('/rows') && url.searchParams.get('version') === versionAt(2);
	});
	await history.getByRole('link', { name: /version 2/ }).click();
	await reread;
	await expect(bar(page)).toContainText('observations version 2');
	await expect(sorted).toHaveAttribute('aria-sort', 'ascending');
	await expect(row).toContainText('salt in the harbour');
});

test('a check for newer versions asks nothing again about who may describe the dataset', async ({
	page,
	context,
}) => {
	const who = person('Ada');
	await signIn(context, who);
	await page.clock.install();
	const asked: string[] = [];
	page.on('request', (req) => {
		if (/\/descriptors\/[^/]+$/.test(new URL(req.url()).pathname)) asked.push(req.url());
	});
	// Not described, and no Schema panel beside its rows to say so: the bar does, and offers it to who may.
	await page.goto('/datasets/lake~acme%24films');
	await page.getByRole('button', { name: 'Close Schema' }).click();
	await expect(bar(page).getByRole('button', { name: 'Describe', exact: true })).toBeVisible();
	const before = asked.length;
	expect(before).toBeGreaterThan(0);
	await writeOnce(page, who.sub, 'lake~acme$films', '9');
	await page.clock.runFor(6_000);
	await expect(bar(page)).toContainText('newer version');
	expect(asked).toHaveLength(before);
});
