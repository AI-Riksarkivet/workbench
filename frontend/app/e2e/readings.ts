import type { Page } from '@playwright/test';
import type { WorkbenchReadings } from '../src/lib/store-readings.ts';
import type { CopiedCanvas } from '@workbench/gpu/perf';

/** What "Copy readings" of the performance readout copies (`perf=1`), taken as a person takes it with the panel shut:
 *  Alt and a click on the chip of one of the page's canvases, with the clipboard standing in for theirs. The click is
 *  dispatched to the chip, so neither the focus nor the pointer moves and nothing opens over the canvas. */
export async function copyReadings(page: Page, chip = 'perf-readout'): Promise<WorkbenchReadings> {
	await page.evaluate(() => {
		const held = window as unknown as { __copied: string | null };
		held.__copied = null;
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText: async (text: string) => void (held.__copied = text) },
		});
	});
	await page.getByTestId(chip).last().dispatchEvent('click', { altKey: true });
	const copied = await page.waitForFunction(
		() => (window as unknown as { __copied: string | null }).__copied,
	);
	return JSON.parse(String(await copied.jsonValue())) as WorkbenchReadings;
}

/** One canvas's part of the page's readings, by the name its readout carries. */
export async function canvasReading(page: Page, name: string): Promise<CopiedCanvas> {
	const reading = (await copyReadings(page)).canvases.find((canvas) => canvas.name === name);
	if (!reading) throw new Error(`the page's readings hold no canvas named ${name}`);
	return reading;
}

/** How many frames a canvas that counts its rebuilds (the labeling canvas, the time strip) built its geometry again
 *  for: a number from its first frame. */
export function rebuildsOf(reading: CopiedCanvas): number {
	if (reading.rebuilds === null) throw new Error(`the canvas ${reading.name} reports no rebuilds`);
	return reading.rebuilds;
}

/** The page's Arrow store as its readings carry it, copied from the store's own chip, which every page shows with
 *  `perf=1`, a canvas or none. */
export async function storeReading(page: Page): Promise<WorkbenchReadings['store']> {
	return (await copyReadings(page, 'store-readout')).store;
}
