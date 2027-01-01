// A read nobody has a use for any more ends its request: the service still answering it holds a place that others wait
// for. The test never answers the reads it holds, so each ends only where the page ends it.

import type { Page, Request } from '@playwright/test';
import { shown, toolbar } from './panel';
import { expect, person, signIn, test } from './session';

const LETTERS = '/datasets/lake~acme%24letters?where=chunk_id.gte.0';
const SURVEY = '/datasets/archive~field%24survey?where=n.gte.0';

const READS = [
	{ read: 'search', panel: 'Results', at: `${LETTERS}&q=harbour&max=results`, door: 'search' },
	{ read: 'page of rows', panel: 'Results', at: `${LETTERS}&max=results`, door: 'rows' },
	{ read: 'map’s matches', panel: 'Atlas', at: `${LETTERS}&max=atlas`, door: 'atlas/matches' },
	{ read: 'plain page', panel: 'Rows', at: SURVEY, door: 'tables/observations/rows' },
	{
		read: 'plain map’s matches',
		panel: 'Atlas',
		at: `${SURVEY}&av=embedding&max=atlas`,
		door: 'tables/observations/matches',
	},
];

/** Hold every filtered read of `door`, and answer how the page ends one, well before the 20 s it is waited for at most. */
async function heldReads(page: Page, door: string) {
	const isOne = (url: URL): boolean =>
		url.pathname.endsWith(`/${door}`) && url.searchParams.has('filter');
	await page.route(isOne, () => {});
	return async (ending: () => Promise<unknown>): Promise<string | undefined> => {
		const asked = (request: Request): boolean => isOne(new URL(request.url()));
		const ended = page.waitForEvent('requestfailed', { predicate: asked, timeout: 10_000 });
		await ending();
		return (await ended).failure()?.errorText;
	};
}

for (const { read, panel, at, door } of READS)
	test(`a ${read} still being read ends when its filter is removed, and when the page is left`, async ({
		consoleGuard,
		page,
		context,
	}) => {
		consoleGuard.allowRefusal('ERR_ABORTED', new RegExp(`/${door}\\?`), 'the reads the page ends');
		await signIn(context, person('Ada'));
		const howEnds = await heldReads(page, door);
		const asked = () =>
			page.waitForRequest((request) => new URL(request.url()).pathname.endsWith(`/${door}`));

		let sent = asked();
		await page.goto(at);
		await sent;
		const remove = toolbar(page, panel).getByRole('button', { name: /^Remove the filter/ });
		expect(await howEnds(() => remove.click())).toBe('net::ERR_ABORTED');
		await expect(page.getByRole('alert')).toHaveCount(0);

		sent = asked();
		await page.goto(at);
		await sent;
		const datasets = page
			.getByRole('navigation', { name: 'Breadcrumb' })
			.getByRole('link', { name: 'Datasets' });
		expect(await howEnds(() => datasets.click())).toBe('net::ERR_ABORTED');
		await expect(page.getByRole('heading', { level: 1, name: 'Datasets' })).toBeVisible();

		// Back on the page, what it was left reading is read.
		await page.unrouteAll();
		await page.goBack();
		await expect(shown(page, panel)).toHaveText(/\d/);
		await expect(shown(page, panel)).not.toHaveText(/…/);
	});
