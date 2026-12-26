/**
 * `@workbench/graph` in an app that is not the workbench (`frontend/examples/graph`), served by itself with no service of
 * the workbench's: the example over two Lance tables its own small server opens (`examples/graph/app.py`), and the page
 * beside it that does what the example does not (`suite/`).
 */
import type { Page } from '@playwright/test';
import { drawnPixels } from './canvas-pixels';
import { graphDrawn } from './graph-drawn';
import { GRAPH_EXAMPLE_PORT } from './ports';
import { expect, test } from './session';

const EXAMPLE = `http://localhost:${GRAPH_EXAMPLE_PORT}`;

/** Wait until the page's one graph stands still, and answer how many nodes it drew. */
async function atRest(page: Page): Promise<number> {
	await expect
		.poll(async () => {
			const last = await graphDrawn(page);
			return last !== null && last.nodes > 0 && last.still;
		})
		.toBe(true);
	return (await graphDrawn(page))!.nodes;
}

test('the example draws the best connected nodes of two tables, adds a node’s neighbours from its server, finds the paths to another, and goes back', async ({
	page,
}) => {
	await page.goto(EXAMPLE);
	await expect(page.getByText('60 of 294 shown')).toBeVisible();
	expect(await atRest(page)).toBe(60);
	const nodes = page.getByRole('listbox', { name: 'Nodes of the graph' });
	await nodes.focus();
	await page.keyboard.press('Home');
	await page.keyboard.press('Enter');
	const detail = page.getByRole('complementary', { name: 'Grey Harbour' });
	await expect(
		detail.getByRole('button', { name: 'from Heron I', exact: true }),
	).toHaveAccessibleDescription('called at 33 calls from 1889 to 1891');

	await detail.getByRole('button', { name: 'Expand' }).click();
	await expect(page.getByText('77 of 294 shown')).toBeVisible();
	await expect(detail.getByRole('button', { name: 'from Nils Nord', exact: true })).toBeVisible();
	expect(await atRest(page)).toBe(77);

	await detail.getByRole('button', { name: 'Paths from here…' }).click();
	await expect(page.getByText('Paths from Grey Harbour: pick where to in the graph')).toBeVisible();
	const [x, y] = (await graphDrawn(page))!.places[0]!;
	const canvas = (await page.getByTestId('graph-canvas').boundingBox())!;
	await page.mouse.click(canvas.x + x, canvas.y + y);
	const paths = page.getByRole('complementary', { name: 'Grey Harbour to Amberwick' });
	await expect(paths.getByRole('status')).toHaveText('2 shortest paths, 2 steps each.');

	const back = page.getByRole('button', { name: /^Back: / });
	await back.click();
	await expect(paths).toHaveCount(0);
	await expect(detail).toBeVisible();
	await back.click();
	await expect(page.getByText('60 of 294 shown')).toBeVisible();
});

test('a graph that can be asked nothing offers neither its neighbours nor paths, beside one that offers both, and goes on drawing once that one is gone', async ({
	page,
}) => {
	await page.goto(`${EXAMPLE}/suite/`);
	const [held, asked] = ['Held', 'Asked'].map((name) => page.getByRole('region', { name }));
	const nodes = (of: typeof held) => of!.getByRole('listbox');
	const acts = (of: typeof held) => of!.getByRole('group', { name: 'Acts on Beta' });
	/** Select the best connected node, and read what its menu offers. */
	const offered = async (of: typeof held): Promise<(string | undefined)[]> => {
		await expect
			.poll(() => drawnPixels(page, of!.getByTestId('graph-canvas')))
			.toBeGreaterThan(100);
		await nodes(of).focus();
		await page.keyboard.press('Home');
		await page.keyboard.press('Enter');
		await page.keyboard.press('m');
		const entries = page.getByRole('menuitem');
		await expect(entries.first()).toBeVisible();
		const texts = (await entries.allTextContents()).map((text) => text.trim().split('  ')[0]);
		await page.keyboard.press('Escape');
		await expect(entries).toHaveCount(0);
		return texts;
	};

	expect(await offered(held)).toEqual(['Select', 'Neighbours only', 'Move…']);
	await expect(acts(held).getByRole('button')).toHaveText(['Neighbours only']);
	expect(await offered(asked)).toEqual([
		'Select',
		'Expand',
		'Neighbours only',
		'Paths from here…',
		'Move…',
	]);
	await expect(acts(asked).getByRole('button')).toHaveText([
		'Expand',
		'Neighbours only',
		'Paths from here…',
	]);
	await expect(page.getByLabel('Picked')).toHaveText('Held:b Asked:b');

	// The keys of what the first cannot be asked do nothing there; the same keys grow the second, and it alone.
	for (const [of, grown] of [
		[held, 3],
		[asked, 4],
	] as const) {
		await nodes(of).focus();
		await page.keyboard.press('e');
		await expect(of!.getByRole('button', { name: `Show only Untyped, ${grown}` })).toBeVisible();
		await page.keyboard.press('p');
	}
	await expect(held!.getByText(/^Paths from/)).toHaveCount(0);
	await expect(asked!.getByText('Paths from Beta: pick where to in the graph')).toBeVisible();
	// What the source fails with is said over the graph.
	await page.keyboard.press('ArrowLeft');
	await page.keyboard.press('Enter');
	await expect(asked!.getByText(/There are no paths today\./)).toBeVisible();

	await expect(
		page.getByRole('group', { name: 'Steps on the graph asked', exact: true }),
	).toBeVisible();
	await page.getByRole('button', { name: 'Close the one asked' }).click();
	await expect(asked!).toHaveCount(0);
	await expect(
		page.getByRole('group', { name: 'Steps on the graph held', exact: true }),
	).toBeVisible();
	await nodes(held).focus();
	await page.keyboard.press('n');
	const narrowed = held!.getByRole('status').filter({ hasText: 'Only Beta and its 2 neighbours' });
	// What an app does with several nodes together is its own to offer: this one does nothing.
	await expect(narrowed.getByRole('button')).toHaveText(['Show all']);
	await expect
		.poll(() => drawnPixels(page, held!.getByTestId('graph-canvas')))
		.toBeGreaterThan(100);
});
