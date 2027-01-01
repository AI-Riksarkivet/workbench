import type { Page } from '@playwright/test';
import type { MockIdentity } from './mock-oidc';
import { expect, person, signIn, test } from './session';
import { DATA, HOME, rail, railRow, WORK } from './rail';
import { EDGE } from './ports';

// Home: where a person lands, what waits for them in their projects, and where they were last.

/** What the annotator answers this person's count with, until told otherwise. */
async function counting(page: Page, who: MockIdentity, kind: 'fail' | 'clear'): Promise<void> {
	const query = new URLSearchParams({ sub: who.sub, path: '/waiting', kind });
	await page.request.post(`${EDGE}/api/viewer/__fault?${query}`);
}

const waiting = (page: Page) =>
	page.getByRole('list', { name: 'Waiting for you' }).getByRole('listitem');

test('a person lands on Home, from an address that names no page too, which says how many items wait for them in each project and opens them in one press', async ({
	page,
	context,
}) => {
	await signIn(context, person('Labeler'));
	await page.goto('/no-such-page');

	await expect(page).toHaveURL(`${EDGE}/`);
	await expect(page.getByRole('heading', { level: 1, name: HOME })).toBeVisible();
	await expect(railRow(page, HOME)).toHaveAttribute('aria-current', 'page');
	// An annotator is offered no review.
	await expect(waiting(page).getByRole('link', { name: /^Review/ })).toHaveCount(0);
	const label = waiting(page)
		.filter({ hasText: 'Letters' })
		.getByRole('link', { name: /^Label \d+ items?$/ });
	const count = /\d+/.exec((await label.textContent()) ?? '')![0];
	await label.click();

	await expect(page).toHaveURL(/\/projects\/letters\?tab=label/);
	// The number is that of the list it opens.
	await expect(page.getByRole('radio', { name: /^To label/ })).toBeChecked();
	await expect(page.getByRole('radio', { name: /^To label/ })).toHaveText(
		new RegExp(`^\\s*To label\\s*${count}\\s*$`),
	);
	await expect(railRow(page, WORK)).toHaveAttribute('aria-current', 'true');

	// Home keeps the way back to where they were.
	await railRow(page, HOME).click();
	const lately = page.getByRole('list', { name: 'Where you were last' });
	await expect(lately.getByRole('link')).toHaveText([/Letters/]);
});

test('Home offers a reviewer the work waiting for their review, and a manager a publish that failed', async ({
	page,
	context,
}) => {
	await signIn(context, person('Reviewer'));
	await page.goto('/');
	// The rest are listed when asked for, and the keyboard goes on from the first of them.
	await expect(waiting(page)).toHaveCount(6);
	await page.getByRole('button', { name: /^Show all \d+ projects$/ }).press('Enter');
	await expect(waiting(page).nth(6).getByRole('link').first()).toBeFocused();
	await waiting(page)
		.getByRole('link', { name: /^Review \d+ items?$/ })
		.first()
		.click();
	await expect(page).toHaveURL(/tab=review/);
	await expect(page.getByRole('radio', { name: /^To review/ })).toBeChecked();

	await signIn(context, person('Manager'));
	await page.goto('/');
	const minutes = waiting(page).filter({ hasText: 'Minutes' });
	await expect(minutes).toContainText('Publish failed');
	await minutes.getByRole('link', { name: 'See why' }).click();
	await expect(page).toHaveURL(/\/projects\/minutes\?tab=publish/);
});

test('with nothing waiting Home says so and offers Data and Work; an annotator that does not answer costs Home its counts alone', async ({
	page,
	context,
	consoleGuard,
}) => {
	const ada = person('Ada');
	await signIn(context, ada);
	await page.goto('/');
	await expect(page.getByText('Nothing waits for you.')).toBeVisible();
	const main = page.getByRole('main');
	await expect(main.getByRole('link', { name: WORK, exact: true })).toBeVisible();
	await main.getByRole('link', { name: DATA, exact: true }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Datasets' })).toBeVisible();

	consoleGuard.allowRefusal(503, /\/api\/annotator\/waiting$/, 'the annotator is away');
	await counting(page, ada, 'fail');
	await page.goto('/');
	await expect(page.getByText('What waits for you could not be counted.')).toBeVisible();
	await expect(rail(page).getByRole('list', { name: 'Places' }).getByRole('link')).toHaveText([
		HOME,
		DATA,
		WORK,
	]);
	await counting(page, ada, 'clear');
	await page.getByRole('button', { name: 'Try again' }).click();
	await expect(page.getByText('Nothing waits for you.')).toBeVisible();
});
