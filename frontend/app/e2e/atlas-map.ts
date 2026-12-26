/** The atlas's map as the browser specs find it: what its last frame drew (`@workbench/atlas/test-hooks`), and a lasso
 *  drawn on it once it stands still. */
import type { Page } from '@playwright/test';
import { entered, expect } from './session';

export type AtlasStats = {
	pointsDrawn: number;
	thumbsDrawn: number;
	thumbsWanted: number;
	thumbsFailed: number;
	thumbPlacement: 'grid' | 'points';
	thumbsOffCentre: number;
	/** The camera the frame was drawn with: device pixels per data unit, among the rest. */
	camera: { x: number; y: number; scale: number };
	/** The names written on the map, and where the active point is ringed, CSS px. */
	names: string[];
	pointSize: number;
	marker: [number, number] | null;
	hovered: [number, number] | null;
	/** Where the listed neighbours are ringed, nearest first, and how many spokes join them to their item. */
	near: [number, number][];
	spokes: number;
	/** Whether nothing is on its way: the camera, a frame, or the canvas to the size of its place. */
	still: boolean;
};
export const atlasStats = (page: Page): Promise<AtlasStats | undefined> =>
	page.evaluate(() => (window as unknown as { __atlasStats?: AtlasStats }).__atlasStats);
/** Resolve once the page and the atlas stand still: its first frame may be drawn before its panel has its height, and the
 *  camera then eases to the fit of the height it gets, under a place read meanwhile. */
export async function atlasAtRest(page: Page): Promise<void> {
	await entered(page);
	await expect.poll(async () => (await atlasStats(page))?.still).toBe(true);
}

/** Where a frame drawn with `camera` puts data (x, y) on the page (the map draws at one device px per css px), of the map
 *  whose canvas is `box`. */
export const placeOf = (
	box: { x: number; y: number; width: number; height: number },
	camera: AtlasStats['camera'],
	x: number,
	y: number,
): { x: number; y: number } => ({
	x: box.x + box.width / 2 + (x - camera.x) * camera.scale,
	y: box.y + box.height / 2 + (y - camera.y) * camera.scale,
});

/** Draw a lasso, a drag with Shift held, between `left` and `right` and down to `bottom`, shares of the canvas. */
export async function lassoBetween(
	page: Page,
	left: number,
	right: number,
	bottom = 0.8,
): Promise<void> {
	await atlasAtRest(page);
	const box = (await page.getByTestId('atlas-canvas').boundingBox())!;
	const at = (x: number, y: number) => [box.x + box.width * x, box.y + box.height * y] as const;
	await page.mouse.move(...at(left, 0.02));
	await page.keyboard.down('Shift');
	await page.mouse.down();
	for (const corner of [at(right, 0.02), at(right, bottom), at(left, bottom)])
		await page.mouse.move(...corner, { steps: 4 });
	await page.mouse.up();
	await page.keyboard.up('Shift');
}
