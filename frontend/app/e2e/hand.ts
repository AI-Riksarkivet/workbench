import { expect, type Page } from '@playwright/test';

/** Moves the pointer to and fro about `at`, a pixel a time as a hand does, until `seen` holds: what goes on while a
 *  press is held must not wait for the hand to rest. */
export async function scrollsWhileMoved(
	page: Page,
	at: { x: number; y: number },
	seen: () => Promise<void>,
): Promise<void> {
	let to = 0;
	await expect(async () => {
		for (let i = 0; i < 20; i += 1) await page.mouse.move(at.x + (to = 1 - to), at.y);
		await seen();
	}).toPass({ intervals: [0], timeout: 10_000 });
}
